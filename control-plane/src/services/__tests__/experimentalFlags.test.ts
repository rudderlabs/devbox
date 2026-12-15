import { describe, expect, it } from "bun:test";
import {
  experimentalEnvName,
  extractExperimentalFlags,
  flagsForTask,
  parseExperimentalFlags,
  parseTaskKeyPrefixFlags,
} from "../experimentalFlags";

describe("experimentalFlags", () => {
  describe("parseExperimentalFlags", () => {
    it("parses a single flag and strips the control token", () => {
      expect(parseExperimentalFlags("Run this\n\n#devbox:exp:FAST_PATH")).toEqual({
        flags: ["FAST_PATH"],
        strippedDescription: "Run this\n\n",
      });
    });

    it("deduplicates multiple flags while preserving first-seen order", () => {
      expect(
        parseExperimentalFlags("#devbox:exp:ONE body #devbox:exp:TWO\n#devbox:exp:ONE"),
      ).toEqual({
        flags: ["ONE", "TWO"],
        strippedDescription: " body \n",
      });
    });

    it("rejects malformed names and leaves them in the prompt", () => {
      expect(
        parseExperimentalFlags(
          [
            "#devbox:exp:lowercase",
            "#devbox:exp:PATH=/tmp",
            "#devbox:exp:BAD-NAME",
            "#devbox:exp:1BAD",
            "keep",
          ].join("\n"),
        ),
      ).toEqual({
        flags: [],
        strippedDescription: [
          "#devbox:exp:lowercase",
          "#devbox:exp:PATH=/tmp",
          "#devbox:exp:BAD-NAME",
          "#devbox:exp:1BAD",
          "keep",
        ].join("\n"),
      });
    });

    it("recognizes flags followed by prose punctuation and preserves the punctuation", () => {
      expect(
        parseExperimentalFlags("Enable #devbox:exp:FAST_PATH. Then #devbox:exp:TRACE2, test"),
      ).toEqual({
        flags: ["FAST_PATH", "TRACE2"],
        strippedDescription: "Enable . Then , test",
      });
    });

    it("recognizes tokens only at start of string or after whitespace", () => {
      expect(parseExperimentalFlags("email#devbox:exp:FAST #devbox:exp:OK")).toEqual({
        flags: ["OK"],
        strippedDescription: "email#devbox:exp:FAST ",
      });
    });

    it("preserves whitespace and blank lines after stripping", () => {
      expect(
        parseExperimentalFlags("first  \n#devbox:exp:ONE\n\n\nsecond #devbox:exp:TWO  "),
      ).toEqual({
        flags: ["ONE", "TWO"],
        strippedDescription: "first  \n\n\n\nsecond   ",
      });
    });

    it("passes through descriptions without tokens unchanged", () => {
      expect(parseExperimentalFlags("first  \n\n\nsecond  ")).toEqual({
        flags: [],
        strippedDescription: "first  \n\n\nsecond  ",
      });
    });
  });

  it("rejects service-link-shaped names before creating sandbox env", () => {
    for (const flag of ["PORT", "SERVICE_HOST", "PORT_53_UDP"]) {
      expect(experimentalEnvName(flag)).toBeNull();
    }
    expect(
      extractExperimentalFlags({
        experimentalFlags: ["FAST_PATH", "PORT", "SERVICE_HOST", "PORT_53_UDP"],
      }),
    ).toEqual(["FAST_PATH"]);
    expect(
      parseExperimentalFlags("#devbox:exp:PORT #devbox:exp:SERVICE_HOST #devbox:exp:OK"),
    ).toEqual({
      flags: ["OK"],
      strippedDescription: "  ",
    });
  });

  describe("extractExperimentalFlags", () => {
    it("defensively extracts sanitized unique flag names from metadata", () => {
      expect(
        extractExperimentalFlags({
          experimentalFlags: ["ONE", "lower", "TWO", "ONE", "PATH=/tmp"],
        }),
      ).toEqual(["ONE", "TWO"]);
    });
  });

  describe("parseTaskKeyPrefixFlags", () => {
    const parse = (value?: string) => parseTaskKeyPrefixFlags({ TASK_KEY_PREFIX_FLAGS: value });

    it("is empty when unset or blank", () => {
      expect(parse()).toEqual([]);
      expect(parse(" ")).toEqual([]);
    });

    it("parses one pair and several", () => {
      expect(parse("ABC-:FAST_PATH")).toEqual([{ prefix: "abc-", flag: "FAST_PATH" }]);
      expect(parse("ABC-:FAST_PATH, ops:TRACE2,ABC-:FOO")).toEqual([
        { prefix: "abc-", flag: "FAST_PATH" },
        { prefix: "ops", flag: "TRACE2" },
        { prefix: "abc-", flag: "FOO" },
      ]);
    });

    it.each([
      ["no colon", "ABC-"],
      ["an empty prefix", ":FOO"],
      ["an empty flag", "ABC-:"],
      ["two colons", "ABC-:FOO:BAR"],
      ["a prefix no key can hold", "ABC_:FOO"],
      ["a flag name with a bad pattern", "ABC-:fast-path"],
      ["a service-link flag name", "ABC-:PORT"],
      ["a bad pair after a good one", "OPS-:FOO,ABC-"],
    ])("refuses %s, naming the setting", (_what, value) => {
      expect(() => parse(value)).toThrow(/^TASK_KEY_PREFIX_FLAGS: /);
    });
  });

  describe("flagsForTask", () => {
    const flags = (key: string, setting: string, stored: string[] = []) =>
      flagsForTask(
        { key, metadata: { experimentalFlags: stored } },
        parseTaskKeyPrefixFlags({ TASK_KEY_PREFIX_FLAGS: setting }),
      );

    it("gives the stored flags alone when no prefix matches", () => {
      expect(flags("ENG-42", "", ["FAST_PATH"])).toEqual(["FAST_PATH"]);
      expect(flags("ENG-42", "ABC-:FOO", ["FAST_PATH"])).toEqual(["FAST_PATH"]);
    });

    it("gives the prefix's flag to a task with none stored", () => {
      expect(flags("ABC-1", "ABC-:FOO")).toEqual(["FOO"]);
    });

    it("gives a flag that is both stored and from the prefix once", () => {
      expect(flags("ABC-1", "ABC-:FOO,ABC-:TRACE2", ["FAST_PATH", "FOO"])).toEqual([
        "FAST_PATH",
        "FOO",
        "TRACE2",
      ]);
    });

    it("gives the flags of every prefix that matches", () => {
      expect(flags("DBX-API-7", "DBX-:FOO,DBX-API-:TRACE2")).toEqual(["FOO", "TRACE2"]);
    });

    it("ignores a prefix found later in the key", () => {
      expect(flags("XABC-1", "ABC-:FOO")).toEqual([]);
    });

    it("ignores case, in the key and in the setting", () => {
      expect(flags("abc-1", "ABC-:FOO")).toEqual(["FOO"]);
      expect(flags("ABC-1", "abc-:FOO")).toEqual(["FOO"]);
    });
  });
});
