import { useState } from "react";
import { clearError, mutate, type Row } from "../data/live";

const CATEGORY: Record<string, string> = { name: "Name", criticism: "Criticism", contact: "Contact", secret: "Secret", health: "Health", money: "Money", unreleased: "Unreleased" };

/** A held note: the original beside the proposed text, with the owner's three choices. */
export function BriefingPrivacy({ review }: { review: Row }) {
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const failed = review.reason === "check_failed";
  const send = async (decision: string, extra: Record<string, unknown> = {}) => {
    if (busy) return;
    setBusy(true); setError("");
    try { await mutate("resolvePrivacy", { kind: review.kind, id: review.objectId, decision, ...extra }); }
    catch { clearError(); setError("Could not save this. Try again."); setBusy(false); }
  };
  const kinds = [...new Set<string>((review.findings ?? []).map((f: Row) => CATEGORY[f.category]).filter(Boolean))];
  return <div className="br-privacy" aria-busy={busy || undefined}>
    <div className="br-main">
      <div className="br-title"><span>{failed ? "Could not check this note" : "Check before this is processed"}</span>{kinds.length > 0 && <span className="ap-muted br-kinds">{kinds.join(", ")}</span>}</div>
      <div className="br-pv">
        <div className="br-pv-col"><h4 className="ap-label">Original</h4><p className="br-pv-text">{review.original}</p></div>
        {(review.proposed !== null || text !== null) && <div className="br-pv-col"><h4 className="ap-label">{text === null ? "Proposed" : "Your edit"}</h4>
          {text === null ? <p className="br-pv-text">{review.proposed ?? "No proposal"}</p>
            : <textarea className="br-pv-edit" value={text} onChange={e => setText(e.target.value)} aria-label="Edited text" rows={Math.min(10, Math.max(3, text.split("\n").length + 1))} />}
        </div>}
      </div>
      {error && <span className="br-why" role="alert">{error}</span>}
      <div className="br-pv-acts">
        {text === null ? <>
          <button className="ab-btn secondary" aria-disabled={busy || undefined} onClick={() => void send("keep_original")}>Keep original</button>
          <button className="ab-btn secondary" onClick={() => setText(review.proposed ?? review.original)}>Edit</button>
          {failed ? <button className="ab-btn primary" aria-disabled={busy || undefined} onClick={() => void send("recheck")}>Check again</button>
            : <button className="ab-btn primary" aria-disabled={busy || !review.proposed || undefined} onClick={() => void send("accept")}>Accept</button>}
        </> : <>
          <button className="ab-btn secondary" onClick={() => setText(null)}>Cancel</button>
          <button className="ab-btn primary" aria-disabled={busy || !text.trim() || undefined} onClick={() => void send("edit", { text })}>Save edit</button>
        </>}
      </div>
    </div>
  </div>;
}
