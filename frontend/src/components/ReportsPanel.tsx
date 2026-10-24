import { useCallback, useEffect, useState } from "react";
import { errorText, toast } from "../actions";
import { api } from "../api";
import { clock, listTime } from "../format";
import { REPORT_REASONS, type ReportView } from "../types";
import { ConfirmButton } from "./ConfirmButton";

type Filter = "open" | "handled" | "all";

const reasonLabel = (value: string) => REPORT_REASONS.find((r) => r.value === value)?.label ?? value;

/** Moderators only: review reports and act on them. */
export function ReportsPanel() {
  const [filter, setFilter] = useState<Filter>("open");
  const [reports, setReports] = useState<ReportView[] | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setError("");
    try {
      const status = filter === "open" ? "open" : "all";
      const list = await api.reports(status);
      setReports(filter === "handled" ? list.filter((r) => r.status !== "open") : list);
    } catch (e) {
      setError(errorText(e));
      setReports([]);
    }
  }, [filter]);

  useEffect(() => {
    setReports(null);
    void load();
  }, [load]);

  async function act(run: () => Promise<void>, done: string) {
    try {
      await run();
      toast(done);
      await load();
    } catch (e) {
      toast(errorText(e));
    }
  }

  return (
    <>
      <header className="panel-head">
        <p className="eyebrow">Moderation</p>
        <h2>Reports</h2>
      </header>
      <div className="panel-tools">
        <div className="tabs tabs-tight" role="tablist">
          {(["open", "handled", "all"] as const).map((f) => (
            <button key={f} role="tab" className="tab" aria-selected={filter === f} onClick={() => setFilter(f)}>
              {f === "open" ? "Open" : f === "handled" ? "Handled" : "All"}
            </button>
          ))}
        </div>
      </div>
      <div className="list-scroll">
        {error && <p className="error">{error}</p>}
        {reports === null && <p className="list-empty">Loading</p>}
        {reports?.length === 0 && !error && (
          <p className="list-empty">{filter === "open" ? "No open reports." : "Nothing here yet."}</p>
        )}
        {reports?.map((r) => (
          <article key={r.id} className={`card report${r.status === "open" ? "" : " is-handled"}`}>
            <div className="report-head">
              <span className="report-who">
                {r.reported}
                {r.reported_suspended && <span className="tag tag-warn">Suspended</span>}
              </span>
              <span className="row-time">{listTime(r.created_at)}</span>
            </div>
            <p className="report-reason">{reasonLabel(r.reason)}</p>
            <p className="hint">Reported by {r.reporter}</p>
            {r.note && <p className="report-note">"{r.note}"</p>}
            {r.message_body !== null && (
              <blockquote className="report-quote">
                {r.message_body || "(no text)"}
                {r.message_files.length > 0 && (
                  <span className="report-files">Files: {r.message_files.join(", ")}</span>
                )}
                <span className="report-meta">
                  {r.message_sent_at ? `Sent ${listTime(r.message_sent_at)} ${clock(r.message_sent_at)}` : ""}
                  {r.message_gone ? " · since deleted" : ""}
                </span>
              </blockquote>
            )}
            {r.status === "open" ? (
              <div className="card-actions">
                <button
                  className="btn btn-small"
                  onClick={() => act(() => api.resolveReport(r.id, "dismiss"), "Report dismissed")}
                >
                  Dismiss
                </button>
                {r.message_id !== null && !r.message_gone && (
                  <ConfirmButton
                    className="btn btn-small"
                    label="Delete message"
                    confirmLabel="Delete for everyone?"
                    onConfirm={() => act(() => api.resolveReport(r.id, "delete_message"), "Message deleted")}
                  />
                )}
                {!r.reported_suspended && (
                  <ConfirmButton
                    className="btn btn-small btn-danger"
                    label="Suspend account"
                    confirmLabel={`Suspend ${r.reported}?`}
                    onConfirm={() => act(() => api.resolveReport(r.id, "suspend"), `${r.reported} suspended`)}
                  />
                )}
              </div>
            ) : (
              <p className="report-resolution">
                {r.status === "dismissed" ? "Dismissed" : `Handled: ${r.resolution}`}
                {r.resolved_by ? ` by ${r.resolved_by}` : ""}
              </p>
            )}
            {r.reported_suspended && (
              <div className="card-actions">
                <ConfirmButton
                  className="btn btn-quiet btn-small"
                  label="Unsuspend"
                  confirmLabel={`Let ${r.reported} back in?`}
                  onConfirm={() => act(() => api.unsuspend(r.reported), `${r.reported} can sign in again`)}
                />
              </div>
            )}
          </article>
        ))}
      </div>
    </>
  );
}
