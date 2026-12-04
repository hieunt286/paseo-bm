/**
 * The decision card (experience concept §5.2): live from the decision store.
 * The same card in every chat and in the Inbox; answering anywhere shows
 * answered everywhere on the next read. Split from `chat-cards.ts` (code
 * review 2026-09-30 §4).
 *
 * Change-014: the request's Main's proposal (`prediction.main`, missions
 * design §8) is the primary option, marked "Main suggests", with its reason
 * under the options; the asker's recommended option keeps its "Recommended"
 * mark. The card's meta line names its kind and class ("DECISION · SCOPE"),
 * as the approved mockup draws it. A Worker's question can be asked back
 * (`decisions.ask`) and shows its conversation (`decisions.thread`); the
 * decision stays open meanwhile.
 *
 * A stored card of a retired mechanism (ADR-053 decisions 1, 3 and 4) — the
 * Orchestrator's decision (`o:`) or an override (`r:`) of one, an action the
 * boundary held (`h:`), a mission split, merge or arbitration, a precedent or
 * autonomy change — is drawn read-only: one still open reads withdrawn, with
 * no option, no own words and no Ask back (`isRetiredDecision`).
 *
 * Pure: no React, no React Native, no `server/` import.
 */
import type { ChatPeer } from "../shared/contracts";
import { askableKindOf, hasOpenAsk, type DecisionThread } from "../shared/decision-threads";
import {
  decisionClassOf,
  decisionKindOf,
  deliveryKindOf,
  effectsOfAnswer,
  isAnswerable,
  needsOwnerConfirmation,
  policyPredictorOf,
  realEffects,
  type AnswerVia,
  type ChatVia,
  type Decision,
  type Effect,
} from "../shared/decisions";
import { missionLineDetailsOf } from "../shared/mission-change";
import { MAX_BODY_LINES, type ChatCard, type ChatRole, type DecisionSeed } from "./chat-card-parse";
import { actorName, party } from "./chat-card-parties";
import type { CardFrameView } from "./chat-card-frame";
import { codedReason, errorCodeOf } from "./errors";
import { ago, localTimeText } from "./format";
import type { Badge } from "./tone";
import type { ConfirmDialog } from "./ui-types";
import { shorten } from "../shared/text";

/** How often an unsettled decision is read again; a settled one is not read again. */
export const DECISION_POLL_MS = 5_000;
/** A decision the store does not have (yet) is looked for this long after its message: the materialiser runs at the end of the Manager's turn. */
export const DECISION_LOOKUP_WINDOW_MS = 10 * 60_000;

/** What `decisions.get` said about a card's decision. */
export type DecisionLookup =
  | { state: "loading" }
  | { state: "failed"; error: unknown }
  | { state: "missing" }
  | { state: "found"; decision: Decision };

/** The lookup of a `decisions.get` result: `E_DECISION_NOT_FOUND` is `missing`, any other failure `failed`. */
export function decisionLookupOf(result: { data?: { decision: Decision } | undefined; error?: unknown; isLoading?: boolean }): DecisionLookup {
  if (result.data !== undefined) return { state: "found", decision: result.data.decision };
  if (result.error !== undefined && result.error !== null) {
    return errorCodeOf(result.error) === "E_DECISION_NOT_FOUND" ? { state: "missing" } : { state: "failed", error: result.error };
  }
  return { state: "loading" };
}

/**
 * When to read the decision again: every `DECISION_POLL_MS` while it can
 * still be answered; never once it is settled; while it is not recorded or
 * unreadable, only within `DECISION_LOOKUP_WINDOW_MS` of its message, so an
 * old chat does not poll for decisions long gone.
 */
export function decisionPollMs(lookup: DecisionLookup, cardAt: Date, now: Date): number | false {
  if (lookup.state === "found") return isAnswerable(lookup.decision) ? DECISION_POLL_MS : false;
  const age = now.getTime() - cardAt.getTime();
  return Number.isNaN(age) || age > DECISION_LOOKUP_WINDOW_MS ? false : DECISION_POLL_MS;
}

/**
 * The line an open override's card carries (autonomy design §B.7): it
 * corrects an answer made for the owner, and the answer goes to the agent
 * that got the first one.
 */
export const OVERRIDE_CARD_LINE = "You are overriding an answer made for you. Your answer goes to the same agent and replaces it.";

/** The line of a retired mechanism's card (ADR-053): nothing acts on it any more. */
export const RETIRED_CARD_LINE = "Retired: paseo-bm no longer acts on this card.";

/** The id prefixes of retired decision kinds: the Orchestrator's (`o:`) and the action boundary's held requests (`h:`). */
const RETIRED_ID_PREFIXES: readonly string[] = ["o:", "h:"];

/** The prepared actions of retired mechanisms: mission splits, merges and arbitrations, precedents and autonomy cells. */
const RETIRED_ACTION_KINDS: ReadonlySet<string> = new Set(["mission-split", "mission-merge", "arbitration", "precedent.save", "autonomy.set"]);

/**
 * True for a stored decision of a retired mechanism (ADR-053 decisions 1, 3
 * and 4): its card is read-only, and one still open reads withdrawn. An
 * override whose answer would go to the Orchestrator (`deliveryKindOf`) is one.
 */
export function isRetiredDecision(decision: Pick<Decision, "id" | "options" | "supersedes">): boolean {
  if (RETIRED_ID_PREFIXES.some((prefix) => decision.id.startsWith(prefix))) return true;
  if (deliveryKindOf(decision) === "orchestrator") return true;
  return decision.options.some((option) => {
    const kind: string | undefined = option.action?.kind;
    return kind !== undefined && RETIRED_ACTION_KINDS.has(kind);
  });
}

/** True for a stored action the retired boundary held (`h:`, ADR-053 decision 4). */
function isHeldId(id: string): boolean {
  return id.startsWith("h:");
}

/** True for a decision whose asker can be asked back: an open Worker's question (`q:`). */
export function canAskBack(decisionId: string): boolean {
  const kind: string | null = askableKindOf(decisionId);
  return kind === "question";
}

/** The option key a words answer confirms under, in `DecisionUi.confirming`. */
export const OWN_WORDS = "*own-words*";

/** The card's own state: what the owner is doing on it right now. */
export interface DecisionUi {
  /** An option key (or `OWN_WORDS`) waiting for the confirmation step; null otherwise. */
  confirming: string | null;
  /** The own-words box, open when not null. */
  words: string | null;
  busy: boolean;
  /** What the last press could not do. */
  error: string | null;
}

export const DECISION_UI_IDLE: DecisionUi = { confirming: null, words: null, busy: false, error: null };

export interface DecisionButton {
  key: string;
  /** The option's own label, unmarked. */
  label: string;
  /** What the row says at its right: `RECOMMENDED_MARK`, the proposer's `SUGGESTS_MARKS` entry, both, or null. */
  mark: string | null;
  /** The one primary action: the option the Main proposed, else the recommended option; the others are secondary. */
  primary: boolean;
  /** Tapping it first asks for the confirmation (release, data, security, cost — X-4). */
  confirm: boolean;
  accessibilityLabel: string;
}

export interface DecisionCardView {
  frame: CardFrameView;
  /** The options, while the decision can be answered (`open` or `needs-confirmation`). */
  options: DecisionButton[];
  /** "Own words…" offered: while the decision can be answered. */
  ownWords: boolean;
  /** "Close as answered" / "Keep open", only while `needs-confirmation`, beside the options. */
  confirmChat: boolean;
  /** The in-place confirmation, Cancel first; null when none is asked. */
  confirm: ConfirmDialog | null;
  /** The Main's reason for the option it suggests ("Main: …"), one muted line under the options; null when none was proposed or the options are hidden. */
  proposal: string | null;
  /** Ask back and the conversation (change-014 outcome 3); null on a decision whose asker cannot be asked. */
  askBack: AskBackView | null;
  details: string[];
}

/** Who wrote one entry of the conversation, oldest first. */
export interface ConversationEntry {
  key: string;
  who: string;
  text: string;
}

/** Ask back on a decision card: the conversation, the button, the box and the line under them. */
export interface AskBackView {
  /** "Ask back" offered: an unsettled `q:` decision, no box, confirmation or own-words box open. */
  offered: boolean;
  /** What a screen reader hears for the Ask back button. */
  accessibilityLabel: string;
  /** The box, open: its label and whether Send can be pressed. */
  box: { label: string; placeholder: string; busy: boolean; sendEnabled: boolean } | null;
  /** The thread, oldest first; empty when nobody asked. */
  conversation: ConversationEntry[];
  /** Not delivered, waiting for the asker, sending, or what the last Send could not do. */
  status: { text: string; tone: "muted" | "warning" | "danger" } | null;
}

/** The card's Ask back state: the box (open when not null), the call in flight, and what the last Send said. */
export interface AskUi {
  text: string | null;
  busy: boolean;
  error: string | null;
  /** The last ask's delivery, from `decisions.ask`; null before one. */
  delivery: "sent" | "queued" | "failed" | null;
}

export const ASK_UI_IDLE: AskUi = { text: null, busy: false, error: null, delivery: null };

/** What a failed delivery of the owner's question says (the question is kept in the thread). */
export const ASK_NOT_DELIVERED = "Not delivered: the asker could not be reached; your question is kept.";

/** Where an answer was given; the retired surfaces (the Orchestrator's chat, Autopilot) are still read in stored answers. */
const VIA_WHERE: Readonly<Record<string, string>> = {
  inbox: " in the Inbox",
  "chat-card": "",
  "chat-manager": " in the Manager's chat",
  "chat-worker": " in the Worker's chat",
  "chat-orchestrator": " in the Orchestrator's chat",
  autopilot: " on Autopilot",
  paseo: " in Paseo's own prompt",
  main: " by the mission's Main",
};

function viaWhere(via: AnswerVia): string {
  return VIA_WHERE[via] ?? "";
}

const CHAT_WORDS: Readonly<Record<string, string>> = {
  "chat-manager": "the Manager's chat",
  "chat-worker": "the Worker's chat",
  "chat-orchestrator": "the Orchestrator's chat",
};

function chatWords(via: ChatVia): string {
  return CHAT_WORDS[via] ?? "a chat";
}

/**
 * Who answered a decision for the owner (missions design §8): the request's
 * Main. A stored answer of a retired answerer (ADR-053 decision 3) still
 * reads as it was: the Orchestrator, "your earlier policy" for one stored
 * with the recommended option as its predictor, "your policy" otherwise.
 */
function policyAnswererOf(decision: Decision): string {
  const predictor: string | null = policyPredictorOf(decision);
  if (predictor === "main") return "the Main";
  return predictor === "orchestrator" ? "the Orchestrator" : predictor === "recommended" ? "your earlier policy" : "your policy";
}

const STATUS_CHIPS: Readonly<Record<Decision["status"], Badge>> = {
  open: { text: "Needs decision", tone: "warning" },
  "needs-confirmation": { text: "Needs confirmation", tone: "warning" },
  answered: { text: "Decided", tone: "success" },
  superseded: { text: "Superseded", tone: "muted" },
  withdrawn: { text: "Withdrawn", tone: "muted" },
  expired: { text: "Expired", tone: "muted" },
};

function agentNamed(id: string | null, agents: readonly ChatPeer[], fallback: ChatRole | null): string {
  const peer = id === null ? undefined : agents.find((candidate) => candidate.id === id);
  return actorName(party(peer, fallback));
}

/** The kind label of a decision card's meta line: `DECISION · SCOPE`, `HELD ACTION · RELEASE`. */
export function decisionKindLabel(decision: Decision): string {
  const kind = isHeldId(decision.id) ? "HELD ACTION" : "DECISION";
  return `${kind} · ${decisionClassOf(decision).toUpperCase()}`;
}

/**
 * A held request's question (`heldQuestionOf`: "The Worker asks to run
 * `<command>`. Held: <why>. Allow it once?") as the card's title — "Run
 * `<command>`?" — and its reason as a line; null when it reads otherwise.
 */
export function heldTitleOf(question: string): { title: string; why: string } | null {
  const match = /^(?:The )?\S+ asks to (.+?) (`[^`]*`)\. Held: ([\s\S]*?)\.? Allow it once\?$/.exec(question.trim());
  if (match === null) return null;
  const verb = match[1]!;
  return { title: `${verb.charAt(0).toUpperCase()}${verb.slice(1)} ${match[2]!}?`, why: `Held: ${match[3]!}.` };
}

function askerOf(role: DecisionSeed["asker"], agentId: string | null, agents: readonly ChatPeer[], decisionId: string | null = null): CardFrameView["actor"] {
  // A stored decision of the retired Orchestrator (ADR-053 decision 1) still names it, with no role mark.
  const asker: string = role;
  if (asker === "orchestrator") return { mark: null, name: "Orchestrator" };
  // A mission's card (`m:`) is stored by the plugin for the mission's Main, which asked (missions design §4.1).
  if (role === "plugin" && decisionId?.startsWith("m:") === true) return { mark: "request", name: "Main" };
  if (role === "plugin") return { mark: null, name: "paseo-bm plugin" };
  return { mark: "worker", name: agentNamed(agentId, agents, "worker") };
}

function effectWords(effects: readonly Effect[]): string {
  return effects.join(", ");
}

/** True when this answer needs the owner's confirmation first (X-4, `CONFIRM_EFFECTS`). */
export function choiceNeedsConfirmation(decision: Pick<Decision, "options">, choice: { optionKey: string } | { words: string }): boolean {
  return needsOwnerConfirmation(effectsOfAnswer(decision, "optionKey" in choice ? { optionKey: choice.optionKey } : { optionKey: null }));
}

function answerLines(decision: Decision, agents: readonly ChatPeer[]): string[] {
  const answer = decision.answer;
  const lines: string[] = [];
  if (answer !== null) {
    const option = answer.optionKey === null ? undefined : decision.options.find((entry) => entry.key === answer.optionKey);
    if (option !== undefined) lines.push(`✓ ${option.label}`);
    else if (answer.words !== null) lines.push(`${answeredBy(answer) === "precedent" ? "Your precedent" : "Your words"}: ${shorten(answer.words, 160)}`);
    else lines.push(`Answered${viaWhere(answer.via)} (confirmed by you).`);
  }
  const delivery = decision.delivery;
  if (delivery !== null) {
    const to = agentNamed(delivery.to, agents, null);
    const name = to === "Agent" ? "the agent" : to;
    lines.push(
      delivery.outcome === "sent"
        ? `Sent to ${name}.`
        : delivery.outcome === "queued"
          ? `Queued for ${name}: it goes when the agent is idle.`
          : delivery.outcome === "held"
            ? `Held for ${name}: it goes with what the agent waits on.`
            : `Could not deliver to ${name}.`,
    );
  }
  return lines;
}

/** Who answered, widened: a stored answer may name a retired answerer (the Orchestrator, a precedent). */
function answeredBy(answer: NonNullable<Decision["answer"]>): string {
  return answer.by;
}

function settledLine(decision: Decision): string | null {
  switch (decision.status) {
    case "superseded":
      return "Replaced by a newer question.";
    case "withdrawn":
      if (isHeldId(decision.id)) return "The request was answered elsewhere, or its agent moved on.";
      return decision.id.startsWith("f:") ? "The incident was handled another way." : "The asker no longer needs an answer.";
    case "expired":
      // A Worker's question, and the owner's override of one, expires when its request finishes (autonomy design §A.3, §B.7).
      return deliveryKindOf(decision) === "question" ? "The request finished." : "Nobody answered in time.";
    default:
      return null;
  }
}

function grantTag(decision: Decision): string | null {
  const grant = decision.grant;
  if (grant === null) return null;
  return grant.usedAt === null ? `grant: ${effectWords(grant.effects)} 1×` : "grant used";
}

function decisionDetails(card: ChatCard, seed: DecisionSeed, decision: Decision | null): string[] {
  const lines = [`Decision: ${seed.id}`];
  const requestId = decision?.requestId ?? card.requestId;
  if (requestId !== null) lines.push(`Request: ${requestId}`);
  if (decision === null) return lines;
  lines.push(`Asked by: ${decision.askedBy.role}${decision.askedBy.agentId === null ? "" : ` ${decision.askedBy.agentId}`} at ${decision.askedAt}`);
  if (decision.subject !== null) lines.push(`Subject: ${decision.subject}`);
  // Stored, or read for a decision stored before classes (autonomy design §B.1, §B.9).
  lines.push(`Class: ${decisionClassOf(decision)}`);
  for (const option of decision.options) {
    const effects = realEffects(option.effects);
    lines.push(`${option.key}: ${option.label}${option.recommended ? " (recommended)" : ""} — effects: ${effects.length === 0 ? "none" : effectWords(effects)}`);
  }
  // ADR-045 decision 1: a step list's acceptance criteria, where the owner answers.
  lines.push(...missionLineDetailsOf(decision.options));
  lines.push(`Status: ${decision.status}${decision.settledAt === null ? "" : ` at ${decision.settledAt}`}`);
  const proposal = proposalOf(decision);
  if (proposal !== null) lines.push(`${SUGGESTS_MARKS[proposal.by]}: ${proposal.optionKey} at ${proposal.at}`);
  if (decision.answer !== null) {
    const by = answeredBy(decision.answer);
    if (by === "orchestrator") lines.push("Answered by: the Orchestrator");
    if (by === "precedent") lines.push(`Answered by: your precedent ${decision.answer.precedentId ?? ""}`.trimEnd());
    if (by === "policy" || by === "main") {
      const predictor: string | null = policyPredictorOf(decision);
      const cls = decision.answer.class ?? decisionClassOf(decision);
      lines.push(`Answered by: ${policyAnswererOf(decision)} (${predictor === "recommended" ? `recommended option, ${cls}` : cls})`);
    }
    lines.push(`Answer via: ${decision.answer.via}`);
    // The answerer's reason: in Details, never on the card's face.
    if (decision.answer.reason !== undefined) lines.push(`Reason: ${decision.answer.reason}`);
  }
  if (decision.grant !== null) {
    lines.push(`Grant: ${effectWords(decision.grant.effects)} until ${decision.grant.expiresAt}${decision.grant.usedAt === null ? "" : `, used at ${decision.grant.usedAt}`}`);
  }
  if (decision.delivery !== null) lines.push(`Delivery: ${decision.delivery.outcome} to ${decision.delivery.to} at ${decision.delivery.at} (${decision.delivery.kind})`);
  if (decision.supersedes !== null) lines.push(`Supersedes: ${decision.supersedes}`);
  if (decision.supersededBy !== null) lines.push(`Superseded by: ${decision.supersededBy}`);
  return lines;
}

export interface DecisionViewInput {
  card: ChatCard;
  lookup: DecisionLookup;
  /** The agents the card can name: the chat's owner and its peers. */
  agents: readonly ChatPeer[];
  ui: DecisionUi;
  /** The message's time in the timeline. */
  cardAt: Date;
  now: Date;
  /** The decision's Ask back thread (`decisions.thread`); absent or null while not read. */
  thread?: DecisionThread | null;
  /** The card's Ask back state; idle when absent. */
  ask?: AskUi;
}

/**
 * Everything a decision card draws, from its seed and the decision as the
 * store has it now. The same card in every chat and in the Inbox: answering
 * anywhere shows answered everywhere on the next read.
 */
export function decisionCardView(input: DecisionViewInput): DecisionCardView {
  const { card, lookup, agents, ui, now } = input;
  const seed = card.decision!;
  const decision = lookup.state === "found" ? lookup.decision : null;
  const frame: CardFrameView = {
    actor: askerOf(decision?.askedBy.role ?? seed.asker, decision?.askedBy.agentId ?? null, agents, decision?.id ?? null),
    // The mockup's meta line: the asker, then when; a decision is always for the owner.
    recipient: null,
    authority: null,
    time: decision === null ? localTimeText(input.cardAt, now) : `asked ${ago(decision.askedAt, now)}`,
    chip: null,
    title: decision?.question ?? seed.question,
    tag: null,
    body: [],
    outline: null,
    status: ui.error === null ? (ui.busy ? { text: "Sending your answer…", tone: "muted" } : null) : { text: ui.error, tone: "danger" },
  };
  const view: DecisionCardView = {
    frame,
    options: [],
    ownWords: false,
    confirmChat: false,
    confirm: null,
    proposal: null,
    askBack: null,
    details: decisionDetails(card, seed, decision),
  };

  if (decision === null) {
    const body =
      lookup.state === "loading"
        ? "Reading the decision…"
        : lookup.state === "failed"
          ? `Could not read the decision${codedReason(lookup.error)}`
          : seed.asker === "worker"
            ? "Not recorded yet: it opens once the Manager has read the report."
            : "This decision is not recorded.";
    return { ...view, frame: { ...frame, body: [body] } };
  }

  // ADR-053: a retired mechanism's card is read-only; one still open reads withdrawn.
  const retired = isRetiredDecision(decision);
  const status: Decision["status"] = retired && isAnswerable(decision) ? "withdrawn" : decision.status;
  const chip = STATUS_CHIPS[status];
  const heldTitle = isHeldId(decision.id) ? heldTitleOf(decision.question) : null;
  // A decision that waits on the owner: its kind in the kind colour, the bar beside it; a settled one muted, no bar of its own.
  const waiting = status === "open" || status === "needs-confirmation";
  const kindTone = waiting ? ("warning" as const) : ("muted" as const);
  const labelled: CardFrameView = {
    ...frame,
    label: { text: decisionKindLabel(decision), tone: kindTone },
    ...(heldTitle === null ? {} : { title: heldTitle.title }),
    ...(waiting ? { bar: kindTone } : {}),
  };
  const askBack = (confirming: boolean) => (retired ? null : askBackOf(decision, ui, confirming, input.thread ?? null, input.ask ?? ASK_UI_IDLE));
  switch (status) {
    case "open": {
      const controls = answerControls(decision, ui);
      return {
        ...view,
        ...controls,
        askBack: askBack(controls.confirm !== null),
        frame: {
          ...labelled,
          // The kind label says it waits on the owner; the effects are in each option's label aloud and in Details.
          chip: null,
          body: decisionKindOf(decision.id) === "override" ? [OVERRIDE_CARD_LINE] : [],
        },
      };
    }
    case "needs-confirmation": {
      // Still answerable: the options stay, and closing it as answered in the chat is one more choice beside them.
      const where = decision.needsConfirmation === null ? "a chat" : chatWords(decision.needsConfirmation.via);
      const at = decision.needsConfirmation === null ? "" : ` at ${localTimeText(new Date(decision.needsConfirmation.at), now)}`;
      const controls = answerControls(decision, ui);
      return {
        ...view,
        ...controls,
        askBack: askBack(controls.confirm !== null),
        frame: {
          ...labelled,
          chip,
          body: [`You wrote in ${where}${at}. Choose an answer, or close it if that message answered it.`],
        },
        confirmChat: controls.confirm === null && ui.words === null,
      };
    }
    case "answered": {
      const answer = decision.answer!;
      // Settled either way, so no answer buttons. A stored answer of a retired answerer reads as it was.
      const answerer = answeredBy(answer);
      const by =
        answerer === "orchestrator"
          ? "answered by the Orchestrator"
          : answerer === "precedent"
            ? "answered by your precedent"
            : answerer === "policy" || answerer === "main"
              ? `decided for you by ${policyAnswererOf(decision)}`
              : `answered by you${viaWhere(answer.via)}`;
      return {
        ...view,
        askBack: askBack(false),
        frame: {
          ...labelled,
          chip,
          authority: `${by} · ${localTimeText(new Date(answer.at), now)}`,
          tag: grantTag(decision),
          body: answerLines(decision, agents).slice(0, MAX_BODY_LINES),
        },
      };
    }
    default:
      return {
        ...view,
        askBack: askBack(false),
        frame: { ...labelled, chip, body: [(retired ? RETIRED_CARD_LINE : settledLine(decision)) ?? ""].filter((line) => line !== "") },
      };
  }
}

/** The mark at the right of the asker's recommended option (drawn in capitals). */
export const RECOMMENDED_MARK = "Recommended";
/** Who proposed the option a card puts first: the request's Main. */
export type Proposer = "main";

/** The mark at the right of the option the Main proposed. */
export const SUGGESTS_MARKS: Readonly<Record<Proposer, string>> = { main: "Main suggests" };

/**
 * The request's Main's proposal (`prediction.main`, missions design §8) on a
 * decision that can still be answered, when it names one of the options;
 * null otherwise. A retired Orchestrator's prediction is never shown
 * (ADR-053 decision 1).
 */
export function proposalOf(decision: Decision): { by: Proposer; optionKey: string; reason: string; at: string } | null {
  if (!isAnswerable(decision) || isRetiredDecision(decision)) return null;
  const predicted = decision.prediction?.main ?? null;
  if (predicted === null) return null;
  return decision.options.some((option) => option.key === predicted.optionKey)
    ? { by: "main", optionKey: predicted.optionKey, reason: predicted.reason, at: predicted.at }
    : null;
}

/** The answer buttons, Own words… and the in-place confirmation of a decision that can still be answered. */
function answerControls(decision: Decision, ui: DecisionUi): Pick<DecisionCardView, "options" | "ownWords" | "confirm" | "proposal"> {
  const proposal = proposalOf(decision);
  const suggestsMark = proposal === null ? null : SUGGESTS_MARKS[proposal.by];
  const options = decision.options.map(
    (option): DecisionButton => {
      const effects = realEffects(option.effects);
      const suggested = proposal?.optionKey === option.key;
      const marks = [...(suggested && suggestsMark !== null ? [suggestsMark] : []), ...(option.recommended ? [RECOMMENDED_MARK] : [])];
      const why = [...(suggested && suggestsMark !== null ? [`the ${suggestsMark} it`] : []), ...(option.recommended ? ["recommended"] : [])];
      return {
        key: option.key,
        label: option.label,
        mark: marks.length === 0 ? null : marks.join(" · "),
        // The Main's proposal is the primary action; the asker's recommendation keeps its mark but is secondary when they differ.
        primary: proposal === null ? option.recommended : suggested,
        confirm: needsOwnerConfirmation(effects),
        accessibilityLabel: `Answer: ${option.label}${why.length === 0 ? "" : ` (${why.join("; ")})`}${effects.length === 0 ? "" : `; allows ${effectWords(effects)}`}`,
      };
    },
  );
  let confirm: DecisionCardView["confirm"] = null;
  if (ui.confirming !== null) {
    const option = decision.options.find((entry) => entry.key === ui.confirming);
    const effects = effectsOfAnswer(decision, { optionKey: option?.key ?? null });
    confirm = {
      title: option === undefined ? "Send your own words?" : `Answer: ${option.label}?`,
      body: `This answer allows ${effectWords(effects)} once, within the hour. Nothing is sent until you confirm.`,
      confirmLabel: "Confirm and send",
      cancelLabel: "Cancel",
      defaultAction: "cancel",
    };
  }
  const shown = confirm === null && ui.words === null;
  return {
    options: shown ? options : [],
    ownWords: confirm === null,
    confirm,
    proposal: shown && proposal !== null ? `Main: ${shorten(proposal.reason, 200)}` : null,
  };
}

/**
 * Ask back (change-014 outcome 3): the conversation of a Worker's question
 * (`q:`), oldest first, and — while it can still be answered — the button,
 * the box, and the line under them. Null for a fallback incident, an
 * override or a mission card (no asker to ask), and for a settled decision
 * nobody asked about.
 */
function askBackOf(decision: Decision, ui: DecisionUi, confirming: boolean, thread: DecisionThread | null, ask: AskUi): AskBackView | null {
  if (!canAskBack(decision.id)) return null;
  const asker = "Worker";
  const entries = thread?.entries ?? [];
  const conversation = entries.map((entry, index) => ({ key: `${index}:${entry.at}`, who: entry.by === "owner" ? "You" : asker, text: entry.text }));
  const accessibilityLabel = `Ask the ${asker} a question before you decide`;
  if (!isAnswerable(decision)) return conversation.length === 0 ? null : { offered: false, accessibilityLabel, box: null, conversation, status: null };
  const box =
    ask.text === null || confirming
      ? null
      : { label: `Ask the ${asker}`, placeholder: `Ask the ${asker} before you decide…`, busy: ask.busy, sendEnabled: !ask.busy && ask.text.trim() !== "" };
  const waiting = thread !== null && hasOpenAsk(thread);
  const status: AskBackView["status"] =
    ask.error !== null
      ? { text: ask.error, tone: "danger" }
      : ask.busy
        ? { text: "Sending your question…", tone: "muted" }
        : waiting && ask.delivery === "failed"
          ? { text: ASK_NOT_DELIVERED, tone: "warning" }
          : waiting
            ? { text: `Waiting for the ${asker}…`, tone: "muted" }
            : null;
  return { offered: box === null && !confirming && ui.words === null, accessibilityLabel, box, conversation, status };
}

/**
 * When to read a decision's thread again: every `DECISION_POLL_MS` while the
 * decision can be answered and the owner's question waits for its reply;
 * otherwise not (an ask from this card refreshes it at once).
 */
export function threadPollMs(decision: Decision | null, thread: DecisionThread | null | undefined): number | false {
  if (decision === null || thread == null || !isAnswerable(decision)) return false;
  return hasOpenAsk(thread) ? DECISION_POLL_MS : false;
}

export type DecisionAskResult = { ok: true; thread: DecisionThread; delivery: "sent" | "queued" | "failed" } | { ok: false; reason: string };

/** One Ask back: ONE `decisions.ask` call; the decision stays open. */
export async function runDecisionAsk(input: {
  id: string;
  text: string;
  ask: (input: { id: string; text: string }) => Promise<{ thread: DecisionThread; delivery: "sent" | "queued" | "failed" }>;
}): Promise<DecisionAskResult> {
  const text = input.text.trim();
  if (text === "") return { ok: false, reason: "Write your question first." };
  try {
    const { thread, delivery } = await input.ask({ id: input.id, text });
    return { ok: true, thread, delivery };
  } catch (failure) {
    return { ok: false, reason: `Could not ask${codedReason(failure)}` };
  }
}

export type DecisionChoice = { optionKey: string } | { words: string };

export type DecisionActResult = { ok: true; decision: Decision } | { ok: false; reason: string };

/**
 * One answer: ONE `decisions.answer` call with the card's surface. `confirmed`
 * is passed only after the owner confirmed on the card.
 */
export async function runDecisionAnswer(input: {
  id: string;
  choice: DecisionChoice;
  confirmed: boolean;
  via: "inbox" | "chat-card";
  answer: (input: { id: string; optionKey?: string; words?: string; confirmed?: true; via: "inbox" | "chat-card" }) => Promise<{ decision: Decision }>;
}): Promise<DecisionActResult> {
  if ("words" in input.choice && input.choice.words.trim() === "") return { ok: false, reason: "Write your answer first." };
  try {
    const { decision } = await input.answer({
      id: input.id,
      ...("optionKey" in input.choice ? { optionKey: input.choice.optionKey } : { words: input.choice.words }),
      ...(input.confirmed ? { confirmed: true as const } : {}),
      via: input.via,
    });
    return { ok: true, decision };
  } catch (failure) {
    return { ok: false, reason: `Could not answer${codedReason(failure)}` };
  }
}

/** The owner's tap on a decision that needs confirmation: ONE `decisions.confirm` call. */
export async function runDecisionConfirm(input: {
  id: string;
  answered: boolean;
  confirm: (input: { id: string; answered: boolean }) => Promise<{ decision: Decision }>;
}): Promise<DecisionActResult> {
  try {
    const { decision } = await input.confirm({ id: input.id, answered: input.answered });
    return { ok: true, decision };
  } catch (failure) {
    return { ok: false, reason: `Could not ${input.answered ? "close" : "reopen"} the decision${codedReason(failure)}` };
  }
}
