import { expect, test, vi } from "vitest";

vi.mock("@opencode/plugin", () => ({
  Plugin: { define: (plugin: unknown) => plugin },
}));

const MARK = "cut-the-slop";
const DIR = "/repo";
const S = "ses_a";
const TEMPLATE = "Over {count}, limit {limit}";

type Call = [name: string, arg?: unknown];

const settle = async (rounds = 6) => {
  for (let i = 0; i < rounds; i++)
    await new Promise((done) => setTimeout(done, 0));
};

async function start(options: Record<string, unknown> = {}) {
  const plugin = (await import("../index")).default as unknown as {
    setup(ctx: any): Promise<() => void>;
  };
  const calls: Call[] = [];
  const prompts: any[] = [];
  const queue: any[] = [];
  let wake: (() => void) | undefined;
  let decide: { allow(): void; deny(): void } | undefined;
  const aborted = { signal: new AbortController().signal };
  const sessions: Record<
    string,
    { parentID?: string; location: { directory: string } }
  > = {
    [S]: { location: { directory: DIR } },
  };
  const ctx: any = {
    options: { chars: 10, attempts: 2, template: TEMPLATE, ...options },
    location: { directory: DIR },
    session: {
      get: async ({ sessionID }: any) => sessions[sessionID],
      context: async () => [],
      interrupt: async () => {
        calls.push(["interrupt"]);
      },
      prompt: async (input: any) => {
        prompts.push(input);
        calls.push(["prompt", input.text]);
      },
    },
    permission: {
      assert: (input: unknown) => {
        calls.push(["assert", input]);
        return new Promise<void>((allow, deny) => {
          decide = {
            allow: () => allow(),
            deny: () => deny(new Error("denied")),
          };
        });
      },
    },
    event: {
      subscribe: ({ signal }: any) => ({
        [Symbol.asyncIterator]() {
          return {
            next: () =>
              new Promise((resolve) => {
                signal.addEventListener(
                  "abort",
                  () => resolve({ done: true }),
                  {
                    once: true,
                  },
                );
                const take = () => {
                  if (queue.length)
                    resolve({ value: queue.shift(), done: false });
                  else wake = take;
                };
                take();
              }),
          };
        },
      }),
    },
  };
  const emit = (type: string, data: Record<string, unknown> = {}) => {
    queue.push({ type, data: { sessionID: S, ...data } });
    wake?.();
    wake = undefined;
  };
  const dispose = await plugin.setup(ctx);
  await settle();
  return {
    calls,
    prompts,
    emit,
    sessions,
    ctx,
    aborted,
    dispose,
    decide: () => {
      if (!decide) throw new Error("no pending permission prompt");
      const current = decide;
      decide = undefined;
      return current;
    },
    names: () => calls.map(([name]) => name),
  };
}

const delta = (text: string, messageID = "msg_reply") =>
  [
    "session.text.delta",
    { delta: text, assistantMessageID: messageID },
  ] as const;

const cut = async (
  run: Awaited<ReturnType<typeof start>>,
  messageID = "msg_reply",
) => {
  run.emit("session.execution.started");
  await settle();
  run.emit(...delta("0123456789a", messageID));
  await settle();
  run.emit("session.execution.interrupted");
  await settle();
};

const userMessage = (
  run: Awaited<ReturnType<typeof start>>,
  metadata?: Record<string, unknown>,
) => {
  run.emit("session.inbox.enqueued", {
    inboxID: "msg_user",
    item: {
      type: "user",
      payload: { text: "hi", metadata },
      delivery: "steer",
    },
  });
};

test("cuts once when the text passes the limit", async () => {
  const run = await start();
  run.emit("session.execution.started");
  run.emit(...delta("0123456"));
  await settle();
  expect(run.names()).toEqual([]);
  run.emit(...delta("789"));
  run.emit(...delta("abc"));
  run.emit(...delta("def"));
  await settle();
  expect(run.names()).toEqual(["interrupt"]);
});

test("a cut asks for a rewrite with the template filled in", async () => {
  const run = await start();
  await cut(run);
  expect(run.calls.slice(1)).toEqual([["prompt", "Over 11, limit 10"]]);
  expect(run.prompts[0]).toMatchObject({
    id: "msg_cutslop_msg_reply_1",
    metadata: { [MARK]: true },
    delivery: "queue",
  });
});

test("counts unicode characters, not bytes or units", async () => {
  const run = await start({ chars: 5 });
  run.emit("session.execution.started");
  run.emit(...delta("ab😀"));
  await settle();
  expect(run.names()).toEqual([]);
  run.emit(...delta("cde"));
  await settle();
  expect(run.names()).toEqual(["interrupt"]);
});

test("stops rewriting at the limit and asks the human", async () => {
  const run = await start();
  await cut(run, "msg_1");
  await cut(run, "msg_2");
  expect(run.names()).toEqual(["interrupt", "prompt", "interrupt", "prompt"]);
  await cut(run, "msg_3");
  expect(run.names().slice(-2)).toEqual(["interrupt", "assert"]);
  expect(run.prompts).toHaveLength(2);
});

test("allow starts a new round of retries", async () => {
  const run = await start();
  for (const id of ["msg_1", "msg_2", "msg_3"]) await cut(run, id);
  run.decide().allow();
  await settle();
  expect(run.names().slice(-1)).toEqual(["prompt"]);
  expect(run.prompts.at(-1).id).toBe("msg_cutslop_msg_3_0");
  await cut(run, "msg_4");
  expect(run.prompts.at(-1).id).toBe("msg_cutslop_msg_4_1");
});

test("deny sends nothing", async () => {
  const run = await start();
  for (const id of ["msg_1", "msg_2", "msg_3"]) await cut(run, id);
  run.decide().deny();
  await settle();
  expect(run.prompts).toHaveLength(2);
});

test("a new message from the human resets the retries", async () => {
  const run = await start();
  await cut(run, "msg_1");
  await cut(run, "msg_2");
  userMessage(run);
  await settle();
  await cut(run, "msg_3");
  expect(run.names().slice(-1)).toEqual(["prompt"]);
  expect(run.prompts.at(-1).id).toBe("msg_cutslop_msg_3_1");
});

test("the plugin's own prompt does not reset the retries", async () => {
  const run = await start();
  await cut(run, "msg_1");
  userMessage(run, { [MARK]: true });
  await settle();
  await cut(run, "msg_2");
  expect(run.prompts.at(-1).id).toBe("msg_cutslop_msg_2_2");
});

test("a new message drops a pending permission prompt", async () => {
  const run = await start();
  for (const id of ["msg_1", "msg_2", "msg_3"]) await cut(run, id);
  userMessage(run);
  await settle();
  run.decide().allow();
  await settle();
  expect(run.prompts).toHaveLength(2);
});

test("a turn that ends over the limit on its own is rewritten", async () => {
  const run = await start();
  run.ctx.session.context = async () => [
    { id: "msg_user", type: "user", time: { created: 1 }, content: [] },
    {
      id: "msg_reply",
      type: "assistant",
      time: { created: 2 },
      content: [
        { type: "text", text: "01234" },
        { type: "text", text: "56789a" },
      ],
    },
  ];
  run.emit("session.execution.succeeded");
  await settle();
  expect(run.calls).toEqual([["prompt", "Over 11, limit 10"]]);
});

test("a turn that ends under the limit resets the retries", async () => {
  const run = await start();
  await cut(run, "msg_1");
  run.ctx.session.context = async () => [
    { id: "msg_user", type: "user", time: { created: 1 }, content: [] },
    {
      id: "msg_reply",
      type: "assistant",
      time: { created: 2 },
      content: [{ type: "text", text: "0123456789" }],
    },
  ];
  run.emit("session.execution.succeeded");
  await settle();
  await cut(run, "msg_2");
  expect(run.prompts.at(-1).id).toBe("msg_cutslop_msg_2_1");
});

test("escape during a turn asks for nothing", async () => {
  const run = await start();
  run.emit("session.execution.started");
  run.emit(...delta("0123"));
  run.emit("session.execution.interrupted");
  await settle();
  expect(run.names()).toEqual([]);
});

test("skips subagents and sessions in other directories", async () => {
  const run = await start();
  run.sessions[S] = { parentID: "ses_parent", location: { directory: DIR } };
  run.emit("session.execution.started");
  run.emit(...delta("0123456789a"));
  run.emit("session.execution.succeeded");
  await settle();
  run.sessions[S] = { location: { directory: "/elsewhere" } };
  run.emit("session.execution.started");
  run.emit(...delta("0123456789a"));
  run.emit("session.execution.succeeded");
  await settle();
  expect(run.names()).toEqual([]);
});

test("sends nothing after the plugin is shut down", async () => {
  const run = await start();
  for (const id of ["msg_1", "msg_2", "msg_3"]) await cut(run, id);
  run.dispose();
  run.decide().allow();
  await settle();
  expect(run.prompts).toHaveLength(2);
});

test.each(["chars", "attempts", "template"])(
  "refuses to load without %s",
  async (key) => {
    await expect(start({ [key]: undefined })).rejects.toThrow(`set "${key}"`);
  },
);

test.each([
  { chars: 0 },
  { chars: -5 },
  { chars: "10" },
  { attempts: 1.5 },
  { template: "   " },
])("refuses invalid option %j", async (options) => {
  await expect(start(options)).rejects.toThrow("cut-the-slop");
});
