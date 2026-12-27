import * as path from "path";

import { BCRecord, RecordValidator } from "../src/components/RecordValidator";
import { DiffRunner, RawChange } from "../src/components/DiffRunner";

describe("RecordValidator", () => {
  const testDir = path.resolve(__dirname, "../data/scenarios/test");
  const oldSpec = path.join(testDir, "sample-openapi-old.yaml");
  const newSpec = path.join(testDir, "sample-openapi-new.yaml");

  it("should generate valid BC Records from raw changes (integration)", () => {
    const diffRunner = new DiffRunner(oldSpec, newSpec);
    const { changes } = diffRunner.run();

    const validator = new RecordValidator();
    const records = validator.process(changes);

    expect(records.length).toBeGreaterThan(0);
    expect(records[0].type).toBe("PROPERTY_RENAMED");
    expect(
      records.some((r) => r.old === "user_name" && r.new === "username"),
    ).toBe(true);
  });

  it("should classify PROPERTY_RENAMED, PROPERTY_REMOVED, and PROPERTY_ADDED accurately", () => {
    const validator = new RecordValidator();

    const rawChanges: RawChange[] = [
      {
        type: "deleted",
        path: "/components/schemas/modified/User/properties",
        oldValue: "user_name",
        description: "old property removed",
      },
      {
        type: "added",
        path: "/components/schemas/modified/User/properties",
        newValue: "username",
        description: "new property added",
      },
      {
        type: "deleted",
        path: "/paths/users/{id}/operations/get/responses",
        oldValue: "legacy_field",
        description: "removed field",
      },
      {
        type: "added",
        path: "/components/schemas/Order/properties",
        newValue: "currency",
        description: "added field",
      },
    ];

    const records = validator.process(rawChanges);

    expect(records).toHaveLength(3);
    expect(records[0]).toMatchObject({
      id: "BC-1",
      type: "PROPERTY_RENAMED",
      schema: "User",
      old: "user_name",
      new: "username",
      endpoint: null,
    });
    expect(records[1]).toMatchObject({
      id: "BC-2",
      type: "PROPERTY_REMOVED",
      schema: "Unknown",
      old: "legacy_field",
      new: null,
      endpoint: "paths/users/{id}",
    });
    expect(records[2]).toMatchObject({
      id: "BC-3",
      type: "PROPERTY_ADDED",
      schema: "Order",
      old: null,
      new: "currency",
      endpoint: null,
    });
  });

  it("should preserve extra deletions/additions within the same schema group", () => {
    const validator = new RecordValidator();

    const rawChanges: RawChange[] = [
      {
        type: "deleted",
        path: "/components/schemas/User/properties",
        oldValue: "user_name",
        description: "",
      },
      {
        type: "added",
        path: "/components/schemas/User/properties",
        newValue: "username",
        description: "",
      },
      {
        type: "deleted",
        path: "/components/schemas/User/properties",
        oldValue: "legacy_token",
        description: "",
      },
    ];

    const records = validator.process(rawChanges);

    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      type: "PROPERTY_RENAMED",
      old: "user_name",
      new: "username",
    });
    expect(records[1]).toMatchObject({
      type: "PROPERTY_REMOVED",
      old: "legacy_token",
      new: null,
    });
  });

  it("should deduplicate repeated changes in process()", () => {
    const validator = new RecordValidator();

    const duplicateChanges: RawChange[] = [
      {
        type: "deleted",
        path: "/components/schemas/User/properties",
        oldValue: "email",
        description: "dup 1",
      },
      {
        type: "deleted",
        path: "/components/schemas/User/properties",
        oldValue: "email",
        description: "dup 2",
      },
    ];

    const records = validator.process(duplicateChanges);
    expect(records).toHaveLength(1);
    expect(records[0].old).toBe("email");
  });

  it("should validate external records and drop invalid ones in validateRecords()", () => {
    const validator = new RecordValidator();

    const validRecord: BCRecord = {
      id: "BC-10",
      type: "PROPERTY_RENAMED",
      schema: "User",
      old: "user_name",
      new: "username",
      endpoint: "paths/users/{id}",
      source_path: "/components/schemas/User",
    };

    const candidates: unknown[] = [
      validRecord,
      { id: "BAD-1", type: "PROPERTY_RENAMED" }, // ناقص نسبت به schema
      null,
      "not-an-object",
    ];

    const valid = validator.validateRecords(candidates);
    expect(valid).toHaveLength(1);
    expect(valid[0].id).toBe("BC-10");
  });
});
