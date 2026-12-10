import { describe, expect, it } from "vitest";
import type { ProjectComponent } from "@/api/useProjects";
import {
  findVariant,
  groupBy,
  groupComponents,
  rowPlaces,
  submissionDate,
  submissionSources,
  submissionTitle,
} from "@/components/Projects/componentGrouping";

let nextId = 0;

const component = (overrides: Partial<ProjectComponent> = {}): ProjectComponent => ({
  featureId: `{F${(nextId += 1)}}`,
  label: "Access Route",
  componentType: "Project component",
  category: "Project Notification",
  subcategory: "Pre EA",
  number: null,
  source: "Proponent",
  comment: null,
  date: "2026-08-25",
  styleCategory: "project_component",
  sensitive: false,
  adjusted: false,
  footprint: false,
  bounds: null,
  ...overrides,
});

const onlySubmission = (components: ProjectComponent[]) => {
  const [group] = groupComponents(components);
  return group.submissions[0];
};

describe("groupBy", () => {
  it("keeps groups and their members in first-seen order", () => {
    expect(groupBy(["b1", "a1", "b2", "a2"], (value) => value[0])).toEqual([
      ["b1", "b2"],
      ["a1", "a2"],
    ]);
  });
});

describe("component type sections", () => {
  it("puts Project Components before Valued Components, whatever the data's order", () => {
    const groups = groupComponents([
      component({ componentType: "Value component" }),
      component({ componentType: "Project component" }),
    ]);

    expect(groups.map(({ title }) => title)).toEqual([
      "Project Components",
      "Valued Components",
    ]);
  });

  it("leaves out a type with no components", () => {
    const groups = groupComponents([component({ componentType: "Value component" })]);

    expect(groups.map(({ type }) => type)).toEqual(["Value component"]);
  });

  it("is empty for a project with nothing submitted", () => {
    expect(groupComponents([])).toEqual([]);
  });
});

describe("submissions", () => {
  it("groups by the category and subcategory pair, in first-met order", () => {
    const [group] = groupComponents([
      component({ category: "Post Decision", subcategory: "Amendment" }),
      component({ category: "Project Notification", subcategory: "Pre EA" }),
      component({ category: "Post Decision", subcategory: "Amendment" }),
    ]);

    expect(group.submissions.map(submissionTitle)).toEqual([
      "Post Decision · Amendment",
      "Project Notification · Pre EA",
    ]);
    expect(group.submissions[0].featureIds).toHaveLength(2);
  });

  it("treats differently cased spellings as one submission", () => {
    const [group] = groupComponents([
      component({ subcategory: "Early engagement" }),
      component({ subcategory: "Early Engagement" }),
    ]);

    expect(group.submissions.map(submissionTitle)).toEqual([
      "Project Notification · Early engagement",
    ]);
  });

  it("ignores spaces around a subcategory", () => {
    const [group] = groupComponents([component({ subcategory: " Pre EA " })]);

    expect(submissionTitle(group.submissions[0])).toBe("Project Notification · Pre EA");
  });

  it("treats a 'none' subcategory as no subcategory", () => {
    const [group] = groupComponents([
      component({ category: "Post Decision", subcategory: "None" }),
      component({ category: "Post Decision", subcategory: null }),
    ]);

    expect(group.submissions).toHaveLength(1);
    expect(submissionTitle(group.submissions[0])).toBe("Post Decision");
  });

  it("shows the number only for an amendment", () => {
    const amendment = onlySubmission([
      component({
        category: "Post Decision",
        subcategory: "Amendment",
        number: "Transmission line Amendment",
      }),
    ]);
    const other = onlySubmission([
      component({ subcategory: "Care and Maintenance", number: "Amendment 1" }),
    ]);

    expect(submissionTitle(amendment)).toBe(
      "Post Decision · Amendment · Transmission line Amendment",
    );
    expect(submissionTitle(other)).toBe("Project Notification · Care and Maintenance");
  });

  it("makes each amendment its own submission, by its number", () => {
    const [group] = groupComponents([
      component({ category: "Post Decision", subcategory: "Amendment", number: "East Amendment" }),
      component({ category: "Post Decision", subcategory: "Amendment", number: "Marine Amendment" }),
      component({ category: "Post Decision", subcategory: "Amendment", number: "East Amendment" }),
    ]);

    expect(group.submissions.map(submissionTitle)).toEqual([
      "Post Decision · Amendment · East Amendment",
      "Post Decision · Amendment · Marine Amendment",
    ]);
  });

  it("does not split a non-amendment submission by number", () => {
    const [group] = groupComponents([
      component({ subcategory: "Care and Maintenance", number: "Amendment 1" }),
      component({ subcategory: "Care and Maintenance", number: null }),
    ]);

    expect(group.submissions).toHaveLength(1);
  });

  it("dates the submission D Mon YYYY, by its latest feature", () => {
    const submission = onlySubmission([
      component({ date: "2024-01-05" }),
      component({ date: "2026-08-25" }),
      component({ date: null }),
    ]);

    expect(submissionDate(submission)).toBe("25 Aug 2026");
  });

  it("lists each source once", () => {
    const submission = onlySubmission([
      component({ source: "Proponent" }),
      component({ source: "Catalogue" }),
      component({ source: "Proponent" }),
    ]);

    expect(submissionSources(submission)).toBe("Proponent, Catalogue");
  });

  it("uses placeholders where the date or source is not recorded", () => {
    const submission = onlySubmission([component({ date: null, source: null })]);

    expect(submissionDate(submission)).toBe("—");
    expect(submissionSources(submission)).toBe("not recorded");
  });
});

describe("labels and their comments", () => {
  it("makes each label one entry", () => {
    const submission = onlySubmission([
      component({ label: "Access Route" }),
      component({ label: "Falls Reservoir" }),
      component({ label: "Access Route" }),
    ]);

    expect(submission.labels.map(({ label }) => label)).toEqual([
      "Access Route",
      "Falls Reservoir",
    ]);
  });

  it("merges features that share a comment into one row", () => {
    const submission = onlySubmission([
      component({ comment: "Amendment 1" }),
      component({ comment: "Amendment 1" }),
    ]);

    const [{ variants }] = submission.labels;
    expect(variants).toHaveLength(1);
    expect(variants[0].comment).toBe("Amendment 1");
    expect(variants[0].features).toHaveLength(2);
  });

  it("merges features with no comment into one row", () => {
    const submission = onlySubmission([component(), component()]);

    expect(submission.labels[0].variants).toHaveLength(1);
  });

  it("keeps a row per distinct comment", () => {
    const submission = onlySubmission([
      component({ label: "Wildlife Habitat Area", comment: "Data sensitive" }),
      component({ label: "Wildlife Habitat Area", comment: "Pacific Water Shrew" }),
      component({ label: "Wildlife Habitat Area", comment: "Data sensitive" }),
    ]);

    expect(submission.labels[0].variants.map(({ comment }) => comment)).toEqual([
      "Data sensitive",
      "Pacific Water Shrew",
    ]);
  });
});

describe("variants", () => {
  it("are keyed by their first feature and list every feature", () => {
    const submission = onlySubmission([
      component({ featureId: "{A}", comment: "Data sensitive" }),
      component({ featureId: "{B}", comment: "Pacific Water Shrew" }),
      component({ featureId: "{C}", comment: "Data sensitive" }),
    ]);

    const [label] = submission.labels;
    expect(label.featureIds).toEqual(["{A}", "{B}", "{C}"]);
    expect(label.variants.map(({ key, featureIds }) => [key, featureIds])).toEqual([
      ["{A}", ["{A}", "{C}"]],
      ["{B}", ["{B}"]],
    ]);
  });

  it("are found by key across every group", () => {
    const groups = groupComponents([
      component({ featureId: "{P}" }),
      component({ featureId: "{V}", componentType: "Value component" }),
    ]);

    expect(findVariant(groups, "{V}")?.featureIds).toEqual(["{V}"]);
    expect(findVariant(groups, null)).toBeUndefined();
  });
});

describe("label order", () => {
  const labelsOf = (labels: string[]) =>
    onlySubmission(labels.map((label) => component({ label }))).labels.map(
      ({ label }) => label,
    );

  it("puts the footprint first and sorts the rest", () => {
    const submission = onlySubmission([
      component({ label: "Pumphouse" }),
      component({ label: "Falls Reservoir" }),
      component({ label: "Project Boundary", footprint: true }),
      component({ label: "Access Route" }),
    ]);

    expect(submission.labels.map(({ label }) => label)).toEqual([
      "Project Boundary",
      "Access Route",
      "Falls Reservoir",
      "Pumphouse",
    ]);
  });

  it("sorts numbers by value and ignores case", () => {
    expect(labelsOf(["Pit 25", "pit 5", "Pit 1", "Pit 15", "access road"])).toEqual([
      "access road",
      "Pit 1",
      "pit 5",
      "Pit 15",
      "Pit 25",
    ]);
  });

  it("gives the same order whatever order the data arrives in", () => {
    const labels = ["Year 15", "Dam", "Year 5", "Year 1"];

    expect(labelsOf(labels)).toEqual(labelsOf([...labels].reverse()));
  });

  it("orders labels that differ only in case the same either way", () => {
    expect(labelsOf(["Pit 5", "pit 5"])).toEqual(labelsOf(["pit 5", "Pit 5"]));
  });
});

describe("comment order", () => {
  const commentsOf = (comments: Array<string | null>) =>
    onlySubmission(
      comments.map((comment) => component({ label: "Supernatant Pond", comment })),
    ).labels[0].variants.map(({ comment }) => comment);

  it("sorts a label's comments with numbers by value", () => {
    expect(
      commentsOf([
        "Year 25 - Figure 4-7",
        "T-Creek Alternative - Figure 4-11",
        "Year 5 - Figure 4-5",
        "year 15 - Figure 4-6",
        "Harper Creek Alternative - Figure 4-11",
        "Year 1 - Figure 4-4",
      ]),
    ).toEqual([
      "Harper Creek Alternative - Figure 4-11",
      "T-Creek Alternative - Figure 4-11",
      "Year 1 - Figure 4-4",
      "Year 5 - Figure 4-5",
      "year 15 - Figure 4-6",
      "Year 25 - Figure 4-7",
    ]);
  });

  it("puts the uncommented row first", () => {
    expect(commentsOf(["Phase 2", null, "Phase 1"])).toEqual([null, "Phase 1", "Phase 2"]);
  });
});

describe("row flags", () => {
  const flagOf = (features: ProjectComponent[]) =>
    onlySubmission(features).labels[0].variants[0].flag;

  it("flags a sensitive row", () => {
    expect(flagOf([component({ sensitive: true })])).toBe("sensitive");
  });

  it("flags a GIS-adjusted row", () => {
    expect(flagOf([component({ adjusted: true })])).toBe("adjusted");
  });

  it("shows only Sensitive where a row is both", () => {
    expect(flagOf([component({ sensitive: true, adjusted: true })])).toBe("sensitive");
  });

  it("flags a merged row by any of its features", () => {
    expect(flagOf([component(), component({ adjusted: true })])).toBe("adjusted");
  });

  it("leaves an unflagged row without one", () => {
    expect(flagOf([component()])).toBeNull();
  });

  it("flags each comment row on its own", () => {
    const [{ variants }] = onlySubmission([
      component({ comment: "Data sensitive", sensitive: true }),
      component({ comment: "Pacific Water Shrew" }),
    ]).labels;

    expect(variants.map(({ flag }) => flag)).toEqual(["sensitive", null]);
  });
});

describe("row places", () => {
  it("finds each feature's row: its section, submission, label and variant", () => {
    const groups = groupComponents([
      component({ featureId: "{A}", label: "Access Route" }),
      component({ featureId: "{B1}", label: "Borrow Pit", comment: "North" }),
      component({ featureId: "{B2}", label: "Borrow Pit", comment: "South" }),
      component({ featureId: "{B3}", label: "Borrow Pit", comment: "South" }),
      component({ featureId: "{V}", componentType: "Value component" }),
    ]);
    const places = rowPlaces(groups);
    const [projectSubmission] = groups[0].submissions;

    expect(places.get("{B3}")).toEqual({
      type: "Project component",
      submissionKey: projectSubmission.key,
      labelIndex: 1,
      variantKey: "{B2}",
    });
    expect(places.get("{A}")?.labelIndex).toBe(0);
    expect(places.get("{V}")?.type).toBe("Value component");
    expect(places.get("{ELSEWHERE}")).toBeUndefined();
  });
});
