import { TooltipButton } from "./tooltip";
import { beginObjectDrag, endObjectDrag } from "../data/object-drag";
import type { KeyboardEvent, ReactNode } from "react";
import type { Theory, Dump } from "./data";


import {
  MagnifyingGlass, Plus, Minus, Microphone, PencilRuler, TrayArrowDown, Check, X, CaretRight, CaretLeft, CaretDown, Pulse, Link,
  Waveform, TextAlignLeft, Sun, Target, Binoculars, MapTrifold, Table, Clock, ArrowUp, ArrowDown, SidebarSimple, Signpost, WarningCircle,
  ArrowsLeftRight, Paperclip, Stop, Play, Pause, ArrowCounterClockwise, ArrowClockwise, Monitor, Image,
  PencilSimple, Globe, Question, PushPin, QuestionMark, Crosshair, Rows, Columns, ChartScatter, ArrowsOutSimple, ArrowsInSimple, TreeStructure, ArrowRight, ArrowLeft, ArrowElbowDownRight, ArrowElbowUpRight, ClockCounterClockwise, Trash, ArrowsMerge, ArrowsSplit, Newspaper, Archive, TrendUp, TrendDown, Funnel, PaperPlaneRight, MagnifyingGlassPlus, MagnifyingGlassMinus, CornersIn, CircleNotch, Sparkle, type Icon as PhosphorIcon, type IconWeight,
} from "@phosphor-icons/react";

/** One glyph per object type. Swap an object's icon here and every jig follows.
 *  `nudge` is optical size compensation in px, so round glyphs sit level with square ones. */
export const OBJECT_ICONS = {
  dump: { icon: TrayArrowDown, nudge: 0 },
  signal: { icon: Pulse, nudge: 0 },
  theme: { icon: Binoculars, nudge: 0 },
  theory: { icon: Target, nudge: 0 },
  prototype: { icon: PencilRuler, nudge: 0 },
} satisfies Record<string, { icon: PhosphorIcon; nudge: number }>;
export type ObjectKind = keyof typeof OBJECT_ICONS;

/** Every glyph in the jigs. Object types come from OBJECT_ICONS. */
const ICONS = {
  ...Object.fromEntries(Object.entries(OBJECT_ICONS).map(([k, v]) => [k, v.icon])) as Record<ObjectKind, PhosphorIcon>,
  // dump kinds
  wave: Waveform,
  text: TextAlignLeft,
  link: Link,
  // actions and things
  search: MagnifyingGlass,
  plus: Plus,
  minus: Minus,
  mic: Microphone,
  check: Check,
  x: X,
  chevron: CaretRight,
  chevronLeft: CaretLeft,
  down: CaretDown,
  sun: Sun,
  map: MapTrifold,
  table: Table,
  clock: Clock,
  arrowUp: ArrowUp,
  arrowDown: ArrowDown,
  sidebar: SidebarSimple,
  turn: Signpost,
  swap: ArrowsLeftRight,
  paperclip: Paperclip,
  send: PaperPlaneRight,
  stop: Stop,
  play: Play,
  pause: Pause,
  undo: ArrowCounterClockwise,
  warning: WarningCircle,
  replay: ArrowClockwise,
  screen: Monitor,
  image: Image,
  edit: PencilSimple,
  globe: Globe,
  ask: Question,
  pin: PushPin,
  questionMark: QuestionMark,
  crosshair: Crosshair,
  expand: ArrowsOutSimple,
  collapse: ArrowsInSimple,
  chain: TreeStructure,
  arrowRight: ArrowRight,
  arrowLeft: ArrowLeft,
  elbowDown: ArrowElbowDownRight,
  elbowUp: ArrowElbowUpRight,
  history: ClockCounterClockwise,
  trash: Trash,
  merge: ArrowsMerge,
  archive: Archive,
  trendUp: TrendUp,
  trendDown: TrendDown,
  funnel: Funnel,
  zoomIn: MagnifyingGlassPlus,
  zoomOut: MagnifyingGlassMinus,
  fit: CornersIn,
  working: CircleNotch,
  tripwire: Signpost,
  suggestion: Sparkle,
  split: ArrowsSplit,
  // surfaces
  briefing: Newspaper,
  sections: Rows,
  columns: Columns,
  timeline: ChartScatter,
} satisfies Record<string, PhosphorIcon>;
export type IconName = keyof typeof ICONS;
export type { IconWeight };

/** fill = active or selected, nothing else. */
export const Icon = ({ name, size = 16, weight = "regular" }: { name: IconName; size?: number; weight?: IconWeight }) => {
  const C = ICONS[name];
  const nudge = name in OBJECT_ICONS ? OBJECT_ICONS[name as ObjectKind].nudge : 0;
  return <C size={size + nudge} weight={weight} aria-hidden />;
};

export const IconButton = ({ icon, label, onClick, pressed, shortcut, disabled }: { icon: IconName; label: string; onClick?: () => void; pressed?: boolean; shortcut?:string; disabled?:boolean }) => (
  <TooltipButton type="button" className="ap-iconbtn" disabled={disabled} aria-keyshortcuts={shortcut} aria-label={label} tooltip={label} onClick={onClick} aria-pressed={pressed}><Icon name={icon} weight={pressed ? "fill" : "regular"} /></TooltipButton>
);

/** Confidence, mine only: five steps. A draft has none. */
export const Conf = ({ n }: { n: number | null }) => (
  <span className="ap-conf" role="img" aria-label={n ? `Confidence ${n} of 5` : "Confidence not set"}>
    {[1, 2, 3, 4, 5].map(i => <i key={i} data-on={n && i <= n ? "" : undefined} />)}
  </span>
);

/** Confidence on previews (06 rule 6): one 20 × 4 track with a proportional fill; unset is an empty track. */
export const Meter = ({ n }: { n: number | null | undefined }) => (
  <span className="ab-meter" role="img" aria-label={n ? `Confidence ${n} of 5` : "Confidence not set"}><i style={{ width: `${(n ?? 0) * 20}%` }} /></span>
);

/** Evidence balance: supports above the line, undermines below. */
export const Balance = ({ s, u }: { s: number; u: number }) => (
  <span className="ap-balance" role="img" aria-label={`${s} support, ${u} undermine`}>
    <span className="ap-num">+{s}</span><span className="ap-num ap-neg">−{u}</span>
  </span>
);

export const Kbd = ({ children }: { children: ReactNode }) => <kbd className="ap-kbd">{children}</kbd>;

export const DumpIcon = ({ d }: { d: Dump }) => <Icon name={d.kind === "voice" ? "wave" : d.kind === "link" ? "link" : "text"} size={14} />;

/** A draft card's edge: its actions, its key handler and its settle and leave states (see ./draft-edge). */
export type CardEdge = { actions: ReactNode; onKeyDown: (e: KeyboardEvent<HTMLElement>) => void; settling?: boolean; leaving?: boolean; shortcuts?: string };

export function TheoryCard({ t, onEnter, onLeave, dim, hot, onClick, compact, edge }: {
  t: Theory; onEnter?: () => void; onLeave?: () => void; dim?: boolean; hot?: boolean; onClick?: () => void; compact?: boolean; edge?: CardEdge;
}) {
  // 06 card anatomy: tile, name (600, up to three lines), the confidence meter right of the first line. No balance, prototype count or marks.
  const card = (
    <div className="ap-card ab-obj ab-card" draggable onDragStart={event=>beginObjectDrag(event,{kind:"theory",id:t.id,label:t.claim})} onDragEnd={endObjectDrag} data-draft={t.draft ? "" : undefined} data-dim={dim ? "" : undefined} data-hot={hot ? "" : undefined}
      data-edge-card={edge ? "" : undefined} aria-keyshortcuts={edge?.shortcuts}
      onPointerEnter={onEnter} onPointerLeave={onLeave} onClick={onClick} onKeyDown={e=>{if(onClick&&(e.key==="Enter"||e.key===" ")){e.preventDefault();onClick();}}} role={onClick ? "button" : undefined} tabIndex={onClick ? 0 : undefined}>
      <Tile kind="theory" draft={t.draft} />
      <div className="ap-card-claim ab-nm">{t.claim}</div>
      {!t.draft && !compact && <span className="ab-rk"><Meter n={t.confidence} /></span>}
    </div>
  );
  // A draft's edge actions sit over the card as its siblings, never inside it, so no button nests in another.
  if (!edge) return card;
  return <div className="ab-edge-host" data-draft={t.draft ? "" : undefined} data-settling={edge.settling ? "" : undefined} data-leaving={edge.leaving ? "" : undefined} onKeyDown={edge.onKeyDown}>
    {card}{edge.actions}
  </div>;
}

/** The floating dump-or-ask pill, bottom centre of the content area. */
export const Pill = ({ sees }: { sees: string }) => (
  <div className="ap-pill-wrap">
    <button className="ap-pill"><Icon name="dump" />Dump or ask<span className="ap-muted">sees {sees}</span><Kbd>⌘J</Kbd></button>
    <TooltipButton className="ap-mic" aria-label="Voice dump" tooltip="Voice dump"><Icon name="mic" /></TooltipButton>
  </div>
);

/** Status marks on previews were removed (RULES 06, 4 Nov): no new dot, challenge dot, open ring or pending badge.
 *  Unseen activity is unread weight on the name instead (see `unseen` props). Kept as a no-op so old call sites compile. */
export type MarkKind = "fresh" | "open" | "challenge";
export const Mark = (_: { kind: MarkKind | "pending"; n?: number }) => null;

/** An object glyph on its pale type tile (RULES 03, 06): 18 in rows, cards and peeks; 24 flush in chips; 32 for a full view's title. */
export type TileKind = ObjectKind | "tripwire" | "suggestion" | "briefing";
const TILE = { row: [18, 12], chip: [24, 14], title: [32, 20] } as const;
/** Glyphs whose artwork sits off-centre in its own viewBox, as a fraction of the glyph size to shift it by. */
const GLYPH_SHIFT: Partial<Record<TileKind, number>> = { tripwire: -0.0314, briefing: 0.0313 };
export const Tile = ({ kind, size = "row", draft, weight }: { kind: TileKind; size?: keyof typeof TILE; draft?: boolean; weight?: IconWeight }) => {
  const [box, glyph] = TILE[size];
  return <span className="ab-tile" data-type={kind} data-size={size} data-draft={draft ? "" : undefined} style={{ width: box, height: box, ...(GLYPH_SHIFT[kind] && { "--glyph-shift": `${GLYPH_SHIFT[kind]! * glyph}px` }) }} aria-hidden>
    <Icon name={kind} size={glyph} weight={weight} />
  </span>;
};

/** A decision on a suggestion or draft (DI-009): a labelled secondary Dismiss (Discard for drafts) left of the primary Accept. Never an X. */
export const Decide = ({ onDismiss, onAccept, dismiss = "Dismiss", accept = "Accept", busy, acceptTitle, acceptKey }: {
  onDismiss: () => void; onAccept: () => void; dismiss?: string; accept?: string; busy?: boolean; acceptTitle?: string; acceptKey?: string;
}) => <span className="ab-decide">
  <button type="button" className="ab-btn secondary" disabled={busy} onClick={e => { e.stopPropagation(); onDismiss(); }}>{dismiss}</button>
  <button type="button" className="ab-btn primary" disabled={busy} title={acceptTitle} aria-keyshortcuts={acceptKey} onClick={e => { e.stopPropagation(); onAccept(); }}>{accept}</button>
</span>;

export const STATUS_COLOUR: Record<string, string> = { idea: "#c9c9c9", building: "#2f6fed", built: "#1f7a4d", shelved: "transparent" };
export const ProtoGlyph = ({ status, selected }: { status: string; selected?: boolean }) => (
  <span className="ap-proto" role="img" data-status={status} title={status} aria-label={status}><Icon name="prototype" size={14} weight={selected ? "fill" : "regular"} /></span>
);
