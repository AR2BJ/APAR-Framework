import * as path from "path";

import { BCRecord, RecordValidator } from "../src/components/RecordValidator";
import { DiffRunner, RawChange } from "../src/components/DiffRunner";

describe("RecordValidator", () => {
  const testDir = path.resolve(__dirname, "../data/scenarios/test");
  const oldSpec = path.join(testDir, "openapi-old.yaml");
  const newSpec = path.join(testDir, "openapi-new.yaml");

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
      endpoint: "users/{id}",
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
      breaking: true,
      schema: "User",
      old: "user_name",
      new: "username",
      endpoint: "paths/users/{id}",
      source_path: "/components/schemas/User",
      classifier: "heuristic",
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

  it("should set correct breaking and severity defaults in process()", () => {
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
        type: "added",
        path: "/components/schemas/Order/properties",
        newValue: "currency",
        description: "",
      },
    ];

    const records = validator.process(rawChanges);

    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      type: "PROPERTY_RENAMED",
      breaking: true,
      severity: "high",
    });
    expect(records[1]).toMatchObject({
      type: "PROPERTY_ADDED",
      breaking: false,
      severity: "low",
    });
  });

  it("should set confidence 0.8 and classifier heuristic in process()", () => {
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
    ];

    const records = validator.process(rawChanges);

    expect(records).toHaveLength(1);
    expect(records[0].confidence).toBe(0.8);
    expect(records[0].classifier).toBe("heuristic");
  });

  it("should normalize external records and enforce schema rules in validateRecords()", () => {
    const validator = new RecordValidator();

    const records = validator.validateRecords([
      {
        id: "BC-1",
        type: "PROPERTY_REMOVED",
        schema: "User",
        old: "user_name",
        new: "should_be_removed",
        endpoint: "paths/users/{id}",
        source_path: "/components/schemas/User",
      },
      {
        id: "BC-2",
        type: "PROPERTY_ADDED",
        schema: "User",
        old: "should_be_removed",
        new: "username",
        endpoint: null,
        source_path: "/components/schemas/User",
      },
    ]);

    expect(records).toHaveLength(2);
    expect(records[0].new).toBeNull();
    expect(records[0].breaking).toBe(true);
    expect(records[1].old).toBeNull();
    expect(records[1].breaking).toBe(false);
  });

  it("should deduplicate identical records in validateRecords()", () => {
    const validator = new RecordValidator();

    const record: BCRecord = {
      id: "BC-1",
      type: "PROPERTY_RENAMED",
      breaking: true,
      schema: "User",
      old: "user_name",
      new: "username",
      endpoint: null,
      source_path: "/components/schemas/User",
    };

    const records = validator.validateRecords([
      record,
      { ...record, id: "BC-2" },
    ]);

    expect(records).toHaveLength(1);
    expect(records[0].id).toBe("BC-1");
  });

  it("should extract endpoint and schema from paths correctly", () => {
    const validator = new RecordValidator();

    const records = validator.process([
      {
        type: "deleted",
        path: "/paths/users/{id}/operations/get/responses",
        oldValue: "legacy_field",
        description: "",
      },
    ]);

    expect(records).toHaveLength(1);
    expect(records[0].endpoint).toBe("users/{id}");
    expect(records[0].schema).toBe("Unknown");
  });

  it("should create UNKNOWN record for a group with no added/deleted string values", () => {
    const validator = new RecordValidator();

    const records = validator.process([
      {
        type: "modified",
        path: "/components/schemas/User/properties",
        description: "type changed",
      },
    ]);

    expect(records).toHaveLength(1);
    expect(records[0].type).toBe("UNKNOWN");
    expect(records[0].old).toBeNull();
    expect(records[0].new).toBeNull();
  });
});
