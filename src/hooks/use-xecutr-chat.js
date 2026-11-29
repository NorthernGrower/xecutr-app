import { useCallback, useRef, useState } from "react";
import { abortTurn, ask } from "@/lib/chat";
import { splitRea } from "@/lib/rea";
import { roadmapItems } from "@/lib/tasks";
import { splitMedia, splitTasks, textOfMessage } from "@/lib/text-segments";

let seq = 0;
const nextId = () => `msg-${Date.now()}-${(seq += 1)}`;
const nextTurnId = () => `turn-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * Sends one turn to this app's own model server through `ask()` and renders the
 * answer it returns, with the route badge of the model that produced it.
 * `onMedia` receives the reply's [[image: …]] requests once the text is up, so
 * a slow generation never holds the answer back.
 *
 * `cancel` pauses the running turn: the gateway aborts the model's stream (so a
 * shared CPU stops working on an answer nobody is waiting for) and the empty
 * answer bubble is dropped.
 */
export default function useXecutrChat({ initialMessages = [], onFiles, onMedia, onTasks, onRea, onPlan, onFinish }) {
  const [messages, setMessages] = useState(initialMessages);
  const [isLoading, setLoading] = useState(false);
  const [paused, setPaused] = useState(false);
  const [error, setError] = useState(null);

  const live = useRef({
    messages: initialMessages,
    onFiles,
    onMedia,
    onTasks,
    onRea,
    onPlan,
    onFinish,
    loading: false,
    turnId: "",
    cancelled: false,
  });
  live.current.messages = messages;
  live.current.onFiles = onFiles;
  live.current.onMedia = onMedia;
  live.current.onTasks = onTasks;
  live.current.onRea = onRea;
  live.current.onPlan = onPlan;
  live.current.onFinish = onFinish;

  /** Generated media lands on the message that asked for it, when it is ready. */
  const attachMedia = useCallback((messageId, items) => {
    if (!items?.length) return;
    setMessages((prev) =>
      prev.map((m) => (m.id === messageId ? { ...m, media: [...(m.media || []), ...items] } : m)),
    );
  }, []);

  const cancel = useCallback(async () => {
    const turnId = live.current.turnId;
    if (!turnId || !live.current.loading) return;

    live.current.cancelled = true;
    live.current.loading = false;
    live.current.turnId = "";
    setLoading(false);
    setPaused(true);

    // The answer bubble is empty until the reply lands, so removing it is the
    // whole of "nothing was produced".
    setMessages((prev) => prev.filter((m) => m.role === "user" || (m.parts && m.parts.length > 0)));

    await abortTurn({ data: { turnId } }).catch(() => {});
  }, []);

  const send = useCallback(async ({ text, providerId = "", model = "", attachments = [], projectId = null, keys = null, mode = "build", rea = false }) => {
    if (live.current.loading) return;

    const turnId = nextTurnId();
    const userMessage = { id: nextId(), role: "user", parts: [{ type: "text", content: text }] };
    const assistantId = nextId();
    const history = [...live.current.messages, userMessage]
      .map((m) => ({ role: m.role, content: textOfMessage(m) }))
      .filter((m) => m.content)
      .slice(-20);

    live.current.loading = true;
    live.current.turnId = turnId;
    live.current.cancelled = false;
    setLoading(true);
    setPaused(false);
    setError(null);
    setMessages((prev) => [...prev, userMessage, { id: assistantId, role: "assistant", parts: [] }]);

    try {
      const result = await ask({
        data: { prompt: text, messages: history, projectId, providerId, model, attachments, keys, mode, rea, turnId },
      });
      if (live.current.cancelled) return;

      const raw = result?.text || "";
      // Media markers are not prose: they come out of the text and become jobs.
      const { text: withoutMedia, requests } = splitMedia(raw);
      // Task markers are the harness's memory: they become pinned project tasks.
      const { text: withoutTasks, requests: taskRequests } = splitTasks(withoutMedia);
      // A REA request is a line the app acts on, never part of the answer.
      const { text: reply, target: reaTarget } = splitRea(withoutTasks);

      setMessages((prev) =>
        prev.map((m) =>
          m.id === assistantId
            ? {
                ...m,
                provider: result?.providerName,
                model: result?.modelLabel,
                route: result?.routes || [],
                parts: reply ? [{ type: "text", content: reply }] : [],
              }
            : m,
        ),
      );

      if (result?.files?.length) live.current.onFiles?.(result.files);
      if (taskRequests.length) live.current.onTasks?.(taskRequests);
      // A plan turn generates nothing: the model may still mark media, so the
      // guard lives here rather than trusting the reply.
      const wanted = mode === "plan" ? [] : requests;
      if (wanted.length) live.current.onMedia?.(wanted, assistantId);
      // REA is only reachable when the project switched it on; the gateway is
      // what told the model it could ask, so the marker is trusted here.
      if (reaTarget && rea) live.current.onRea?.(reaTarget);

      // A plan turn's numbered steps can be loaded into the task list as they
      // are: they are the roadmap the person just agreed to.
      if (mode === "plan" && reply) {
        const steps = roadmapItems(reply);
        if (steps.length) live.current.onPlan?.(steps);
      }

      if (reply) {
        live.current.onFinish?.({
          text: reply,
          provider: result?.providerName,
          model: result?.modelLabel,
          route: result?.routes || [],
          tasks: taskRequests,
          persisted: Boolean(result?.persisted),
        });
      }
    } catch (err) {
      if (!live.current.cancelled) setError(err?.message || "The model server did not answer.");
    } finally {
      if (!live.current.cancelled) {
        setMessages((prev) => prev.filter((m) => m.id !== assistantId || m.parts.length > 0));
      }
      live.current.loading = false;
      live.current.turnId = "";
      setLoading(false);
    }
  }, []);

  return { messages, send, cancel, isLoading, paused, error, attachMedia };
}