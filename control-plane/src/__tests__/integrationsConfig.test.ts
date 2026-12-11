import { describe, expect, it } from "bun:test";
import { parseSlackConfig } from "../integrationsConfig";

const SLACK_ENV = {
  SLACK_BOT_TOKEN: "xoxb-test",
  SLACK_CHANNEL_ID: "C123",
};

const BAD_SWITCH_VALUES = ["True", "yes", "1"];

describe("parseSlackConfig", () => {
  it("SLACK: on with every setting", () => {
    expect(parseSlackConfig({ ...SLACK_ENV, SLACK_ENABLED: "true" })).toEqual({
      botToken: "xoxb-test",
      channel: "C123",
      threadAttachmentSource: "",
    });
  });

  it("SLACK: the thread source, next to the channel or instead of it", () => {
    const on = { SLACK_ENABLED: "true", SLACK_THREAD_ATTACHMENT_SOURCE: " my-slack-app " };
    expect(parseSlackConfig({ ...SLACK_ENV, ...on })).toEqual({
      botToken: "xoxb-test",
      channel: "C123",
      threadAttachmentSource: "my-slack-app",
    });
    expect(parseSlackConfig({ SLACK_BOT_TOKEN: "xoxb-test", ...on })).toEqual({
      botToken: "xoxb-test",
      channel: "",
      threadAttachmentSource: "my-slack-app",
    });
    // Blank is unset.
    expect(
      parseSlackConfig({ ...SLACK_ENV, ...on, SLACK_THREAD_ATTACHMENT_SOURCE: "  " }),
    ).toMatchObject({ threadAttachmentSource: "" });
  });

  it("SLACK: a thread source that is not a name", () => {
    for (const bad of ["my slack app", "-app", "a,b", '{"source":"x"}', "a".repeat(65)]) {
      expect(() =>
        parseSlackConfig({
          ...SLACK_ENV,
          SLACK_ENABLED: "true",
          SLACK_THREAD_ATTACHMENT_SOURCE: bad,
        }),
      ).toThrow(`SLACK_THREAD_ATTACHMENT_SOURCE: "${bad}" is not a source name`);
    }
    // Ignored, like the other settings, while Slack is off.
    expect(
      parseSlackConfig({ ...SLACK_ENV, SLACK_THREAD_ATTACHMENT_SOURCE: "my slack app" }),
    ).toBeUndefined();
  });

  it("SLACK: on with a setting missing", () => {
    expect(() => parseSlackConfig({ SLACK_ENABLED: "true" })).toThrow(
      new Error(
        "SLACK_ENABLED is true but these are missing: SLACK_BOT_TOKEN, SLACK_CHANNEL_ID or SLACK_THREAD_ATTACHMENT_SOURCE",
      ),
    );
    expect(() => parseSlackConfig({ SLACK_ENABLED: "true", SLACK_BOT_TOKEN: "x" })).toThrow(
      new Error(
        "SLACK_ENABLED is true but these are missing: SLACK_CHANNEL_ID or SLACK_THREAD_ATTACHMENT_SOURCE",
      ),
    );
    expect(() =>
      parseSlackConfig({ SLACK_ENABLED: "true", SLACK_THREAD_ATTACHMENT_SOURCE: "my-slack-app" }),
    ).toThrow(new Error("SLACK_ENABLED is true but these are missing: SLACK_BOT_TOKEN"));
  });

  it("SLACK: off ignores its settings", () => {
    expect(parseSlackConfig({ ...SLACK_ENV })).toBeUndefined();
    expect(parseSlackConfig({ ...SLACK_ENV, SLACK_ENABLED: "" })).toBeUndefined();
    expect(parseSlackConfig({ ...SLACK_ENV, SLACK_ENABLED: "false" })).toBeUndefined();
  });

  it("SLACK: an invalid switch value", () => {
    for (const v of BAD_SWITCH_VALUES) {
      expect(() => parseSlackConfig({ ...SLACK_ENV, SLACK_ENABLED: v })).toThrow(
        new Error(`SLACK_ENABLED must be true or false, got "${v}"`),
      );
    }
  });
});
