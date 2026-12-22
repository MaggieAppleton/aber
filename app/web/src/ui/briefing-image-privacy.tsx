import { useState } from "react";
import { clearError, mutate, type Row } from "../data/live";

const CATEGORY: Record<string, string> = { name: "Name", handle: "Handle", message: "Message", face: "Face", criticism: "Criticism", secret: "Secret", personal: "Personal details" };

/** A held image: the picture, what the check saw, and the owner's choice. It stays private until they choose. */
export function BriefingImagePrivacy({ review }: { review: Row }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const failed = review.reason === "check_failed";
  const send = async (decision: string) => {
    if (busy) return;
    setBusy(true); setError("");
    try { await mutate("resolveImagePrivacy", { mediaId: review.mediaId, decision }); }
    catch { clearError(); setError("Could not save this. Try again."); setBusy(false); }
  };
  const kinds = [...new Set<string>((review.categories ?? []).map((c: string) => CATEGORY[c]).filter(Boolean))];
  return <div className="br-privacy br-image" aria-busy={busy || undefined}>
    <div className="br-main">
      <div className="br-title"><span>{failed ? "Could not check this image" : "Is this image safe to make public?"}</span>{kinds.length > 0 && <span className="ap-muted br-kinds">{kinds.join(", ")}</span>}</div>
      <div className="br-pv">
        <div className="br-pv-col"><h4 className="ap-label">Image</h4><img className="br-img" src={`/media/${review.mediaId}`} alt="The image waiting for review" loading="lazy" /></div>
        <div className="br-pv-col"><h4 className="ap-label">{failed ? "Why it waits" : "What the check saw"}</h4><p className="br-pv-text">{failed ? "The check did not finish, so the image stays private. Check again, or decide yourself." : review.note || "The check was not sure."}</p>
          <p className="br-pv-text ap-muted">Private until you choose. A private image is never shown to the model or exported.</p></div>
      </div>
      {error && <span className="br-why" role="alert">{error}</span>}
      <div className="br-pv-acts">
        {failed && <button className="ab-btn secondary" aria-disabled={busy || undefined} onClick={() => void send("recheck")}>Check again</button>}
        <button className="ab-btn secondary" aria-disabled={busy || undefined} onClick={() => void send("public")}>Make public</button>
        <button className="ab-btn primary" aria-disabled={busy || undefined} onClick={() => void send("private")}>Keep private</button>
      </div>
    </div>
  </div>;
}
