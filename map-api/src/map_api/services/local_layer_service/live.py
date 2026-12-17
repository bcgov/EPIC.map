"""Hosted layers read straight from the BCGW rather than from our copy.

Columns are named, never `*`: the warehouse table also holds emails and private comments.
"""
from typing import Iterator, Optional

from map_api.services.proxy_service import ProxyService


# BC Albers, which the warehouse stores everything in.
BCGW_SRID = 3005


class PipReader:
    """PIP consultation areas. The table repeats an area once per contact."""

    TABLE = 'whse_admin_boundaries.pip_consultation_areas_sp'

    # The same on every row of an area.
    AREA_COLUMNS = (
        'cnsltn_area_guid',
        'cnsltn_area_name',
        'cnsltn_area_label',
        'cnsltn_area_mapsource',
        'cnsltn_area_verified_ind',
        'cnsltn_area_low_confidence_ind',
        'cnsltn_area_sensitivity',
        'cnsltn_area_asserted_agg_ind',
        'cnsltn_area_update_date',
        'contact_type',
        'feature_code',
    )

    # Contact key, as LocalLayerFeatureSchema serves it -> column.
    CONTACT_COLUMNS = {
        'contactGuid': 'contact_guid',
        'organizationType': 'organization_type',
        'organizationName': 'contact_organization_name',
        'contactName': 'contact_name',
        'address': 'contact_address',
        'city': 'contact_city',
        'province': 'contact_province',
        'postalCode': 'contact_postal_code',
        'phoneNumber': 'contact_phone_number',
    }

    # Each area once, with how many contacts repeat it.
    _AREAS = """
        select cnsltn_area_guid, cnsltn_area_name, contact_count,
               sdo_util.to_wkbgeometry(shape) as shape
        from (
            select t.cnsltn_area_guid, t.cnsltn_area_name, t.shape,
                   count(*) over (partition by t.cnsltn_area_guid) as contact_count,
                   row_number() over (partition by t.cnsltn_area_guid order by t.objectid) as repeat
            from {table} t
            {where}
        )
        where repeat = 1
    """

    AREAS_IN_BOX = _AREAS.format(table=TABLE, where=f"""
            where sdo_filter(t.shape, sdo_geometry(
                2003, {BCGW_SRID}, null, sdo_elem_info_array(1, 1003, 3),
                sdo_ordinate_array(:xmin, :ymin, :xmax, :ymax))) = 'TRUE'""")

    # The warehouse is not checked the way a delivered extract was.
    ALL_AREAS = _AREAS.format(table=TABLE, where='where t.shape is not null')

    CONTACTS = f"""
        select {', '.join((*AREA_COLUMNS, *CONTACT_COLUMNS.values()))}
        from {TABLE}
        where cnsltn_area_guid = :guid
        order by contact_organization_name, contact_guid
    """

    SHAPE = f"""
        select sdo_util.to_wkbgeometry(t.shape) as shape
        from {TABLE} t
        where t.cnsltn_area_guid = :guid and rownum = 1
    """

    TOUCHING = f"""
        select distinct t.cnsltn_area_guid as id, t.cnsltn_area_name as name
        from {TABLE} t
        where sdo_anyinteract(t.shape, sdo_geometry(:outline, {BCGW_SRID})) = 'TRUE'
        order by name, id
    """

    LAST_UPDATED = f'select max(cnsltn_area_update_date) as updated from {TABLE}'

    @classmethod
    def areas_in_box(cls, xmin: float, ymin: float, xmax: float, ymax: float) -> list:
        """Return what a tile carries for each area in a BC Albers box, plus its `shape` as WKB."""
        return ProxyService.rows(cls.AREAS_IN_BOX, xmin=xmin, ymin=ymin, xmax=xmax, ymax=ymax)

    @classmethod
    def area_batches(cls, size: int) -> Iterator[list]:
        """Yield what areas_in_box does for the whole province, `size` areas at a time."""
        return ProxyService.batches(cls.ALL_AREAS, size)

    @classmethod
    def record(cls, guid: str) -> Optional[dict]:
        """Return one area with its contacts folded in, plus its `shape` as WKB."""
        rows = ProxyService.rows(cls.CONTACTS, guid=guid)
        shapes = ProxyService.rows(cls.SHAPE, guid=guid) if rows else []
        if not shapes:
            return None
        return {
            **{column: rows[0][column] for column in cls.AREA_COLUMNS},
            'contact_count': len(rows),
            'contacts': [
                {key: row[column] for key, column in cls.CONTACT_COLUMNS.items()} for row in rows
            ],
            'shape': shapes[0]['shape'],
        }

    @classmethod
    def touching(cls, outline: str) -> list:
        """Return the id and name of each area touching `outline`, WKT in BC Albers."""
        return ProxyService.rows(cls.TOUCHING, clobs=('outline',), outline=outline)

    @classmethod
    def last_updated(cls):
        """Return when an area was last changed, or None."""
        return ProxyService.rows(cls.LAST_UPDATED)[0]['updated']
