import { Plugin } from "@opencode/plugin";

const MARK = "cut-the-slop";

const countChars = (text: string) => [...text].length;

export default Plugin.define({
  id: "cut-the-slop",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as Record<string, unknown>;
    const required = <T>(
      key: string,
      valid: (value: unknown) => value is T,
    ) => {
      const value = options[key];
      if (!valid(value))
        throw new Error(`cut-the-slop: set "${key}" in the plugin options`);
      return value;
    };
    const isCount = (value: unknown): value is number =>
      typeof value === "number" && Number.isInteger(value) && value > 0;
    const isText = (value: unknown): value is string =>
      typeof value === "string" && value.trim().length > 0;
    const limit = required("chars", isCount);
    const maxAttempts = required("attempts", isCount);
    const template = required("template", isText);
    const attempts = new Map<string, number>();
    const asks = new Map<string, symbol>();
    const turns = new Map<
      string,
      { text: string; messageID: string; cut: boolean }
    >();
    const watched = new Map<string, Promise<boolean>>();

    function isWatched(sessionID: string) {
      let promise = watched.get(sessionID);
      if (!promise) {
        promise = ctx.session
          .get({ sessionID })
          .then(
            (info) =>
              !info.parentID &&
              info.location.directory === ctx.location.directory,
          );
        watched.set(sessionID, promise);
      }
      return promise;
    }

    async function sendRewrite(
      sessionID: string,
      replyToID: string,
      text: string,
    ) {
      if (controller.signal.aborted) return;
      await ctx.session.prompt({
        sessionID,
        id: `msg_cutslop_${replyToID}_${attempts.get(sessionID)}`,
        text,
        metadata: { [MARK]: true },
        delivery: "queue",
      });
    }

    async function requestRewrite(
      sessionID: string,
      replyToID: string,
      count: number,
    ) {
      const attempt = attempts.get(sessionID) ?? 0;
      const text = template
        .replaceAll("{count}", String(count))
        .replaceAll("{limit}", String(limit));
      if (attempt < maxAttempts) {
        attempts.set(sessionID, attempt + 1);
        await sendRewrite(sessionID, replyToID, text);
        return;
      }
      if (asks.has(sessionID)) return;
      const ask = Symbol();
      asks.set(sessionID, ask);
      void (async () => {
        try {
          await ctx.permission.assert({
            sessionID,
            action: "cut-the-slop.continue",
            resources: [
              `${count} characters after ${attempt} retries, limit ${limit}`,
            ],
          });
          if (asks.get(sessionID) !== ask) return;
          attempts.set(sessionID, 0);
          await sendRewrite(sessionID, replyToID, text);
        } catch {
          // denied, or the rewrite could not be sent: stop here
        } finally {
          if (asks.get(sessionID) === ask) asks.delete(sessionID);
        }
      })();
    }

    async function checkFinishedTurn(sessionID: string) {
      if (!(await isWatched(sessionID))) return;
      const page = await ctx.session.context({ sessionID });
      const messages =
        page[0] &&
        page.at(-1) &&
        page[0].time.created > page.at(-1)!.time.created
          ? page.toReversed()
          : page;
      const userIndex = messages.findLastIndex((m) => m.type === "user");
      const user = messages[userIndex];
      if (!user) return;
      const text = messages
        .slice(userIndex + 1)
        .filter((m) => m.type === "assistant")
        .flatMap((m) => m.content)
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
      const count = countChars(text);
      if (count <= limit) {
        attempts.delete(sessionID);
        return;
      }
      await requestRewrite(sessionID, user.id, count);
    }

    const controller = new AbortController();
    void (async () => {
      const types = [
        "session.execution.started",
        "session.text.delta",
        "session.execution.succeeded",
        "session.execution.interrupted",
        "session.inbox.enqueued",
      ] as const;
      for await (const event of ctx.event.subscribe({
        types,
        signal: controller.signal,
      })) {
        const sessionID = event.data.sessionID;
        try {
          if (event.type === "session.execution.started") {
            turns.delete(sessionID);
            watched.delete(sessionID);
          } else if (event.type === "session.text.delta") {
            if (!(await isWatched(sessionID))) continue;
            const turn = turns.get(sessionID) ?? {
              text: "",
              messageID: event.data.assistantMessageID,
              cut: false,
            };
            turns.set(sessionID, turn);
            turn.messageID = event.data.assistantMessageID;
            turn.text += event.data.delta;
            if (!turn.cut && countChars(turn.text) > limit) {
              turn.cut = true;
              await ctx.session.interrupt({ sessionID, resume: false });
            }
          } else if (event.type === "session.execution.interrupted") {
            const turn = turns.get(sessionID);
            if (turn?.cut) {
              turn.cut = false;
              await requestRewrite(
                sessionID,
                turn.messageID,
                countChars(turn.text),
              );
            }
          } else if (event.type === "session.inbox.enqueued") {
            const item = event.data.item;
            if (item.type !== "user" || item.payload.metadata?.[MARK]) continue;
            attempts.delete(sessionID);
            asks.delete(sessionID);
          } else {
            turns.delete(sessionID);
            await checkFinishedTurn(sessionID);
          }
        } catch (error) {
          console.error("cut-the-slop:", error);
        }
      }
    })();
    return () => controller.abort();
  },
});
