import { useEffect } from "react";
import { hideWmsLayer, showRasterLayer } from "@/components/Layers/layerUtils";
import { useLayers } from "@/components/Layers/LayersContext";
import { useSecuredSession } from "@/components/Layers/SecuredSessionContext";
import { DEFAULT_LAYER_OPACITY, MIN_ZOOM } from "@/utils/config";
import { securedLayerId, type SecuredLayerSpec } from "@/utils/securedLayers";
import { sgwWmsTileUrl } from "@/utils/sgw";
import { useMapWidget } from "@/widget/MapWidgetContext";

/**
 * Draws one restricted layer from SGW, following its row in the panel.
 *
 * Mounted whether or not it is on, like HostedLayer. Being on is session
 * state; the raster is SGW's own styling, so the slider is an opacity.
 */
export default function SecuredLayer({ spec }: { spec: SecuredLayerSpec }) {
  const { map, visibleIds, opacities } = useLayers();
  const { secureGeoServerUrl: root } = useMapWidget();
  const { access } = useSecuredSession();

  const layerId = securedLayerId(spec.objectName);
  // A layer the user turned on and then lost access to stops drawing with its row.
  const visible =
    Boolean(root) && visibleIds.has(layerId) && access[layerId] !== "denied";
  const opacity = opacities[layerId] ?? DEFAULT_LAYER_OPACITY;

  useEffect(() => {
    if (!map) return;
    if (!visible || !root) {
      hideWmsLayer(map, layerId);
      return;
    }
    showRasterLayer(
      map,
      layerId,
      sgwWmsTileUrl(root, spec),
      opacity,
      spec.minZoom ?? MIN_ZOOM,
    );
  }, [map, visible, root, layerId, spec, opacity]);

  return null;
}
