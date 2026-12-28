import { useEffect, useState } from "react";
import type { WeekPeriod } from "../../lib/week-calendar";
import { reviewLabels } from "../../public/report-format.js";
import { History, minute, periodLabel, type Audit } from "./week-display";
import { ReportDetails, type ReportRow } from "./report-details";

type Request = <T>(path: string) => Promise<T>;
type Pointer = { currentReportId: string | null; reportId?: string | null };
type Publications = Pointer & {
  sourceKey: string;
  latestClosed: WeekPeriod | null;
  releases: Record<string, { end: string; revision: number | null }>;
  history: Audit<Pointer>[];
};

export function WeekPublications({
  sourceKey,
  request,
}: {
  sourceKey: string;
  request: Request;
}) {
  const [state, setState] = useState<Publications>();
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  function version(id: string | null) {
    if (!id) return "未设置";
    const release = state?.releases?.[id];
    return (
      <>
        {release && (
          <>
            {minute(release.end)} 截止（北京时间） ·{" "}
            {release.revision === null
              ? "旧版校订稿"
              : release.revision
                ? "修订 " + release.revision
                : "初稿"}{" "}
          </>
        )}
        <a href={"/preview/" + id}>{id}</a>
      </>
    );
  }
  useEffect(() => {
    let stopped = false;
    async function read() {
      try {
        const data = await request<Publications>("admin/week-publications");
        if (stopped) return;
        if (data.sourceKey !== sourceKey) throw new Error();
        setState(data);
        setError(false);
      } catch {
        if (!stopped) setError(true);
      }
    }
    void read();
    const reload = () => void read();
    window.addEventListener("focus", reload);
    return () => {
      stopped = true;
      window.removeEventListener("focus", reload);
    };
  }, [sourceKey, request, revision]);
  return (
    <section className="panel week-management" aria-label="周报发布与切换">
      <div className="week-line">
        <h3>团队当前周报</h3>
        <button className="secondary" onClick={() => setRevision((i) => i + 1)}>
          刷新发布记录
        </button>
      </div>
      {error ? (
        <p role="alert">暂时无法读取发布记录，请刷新后重试。</p>
      ) : !state ? (
        <p role="status">正在读取发布记录…</p>
      ) : null}
      {state && (
        <>
          <p>当前周报　{version(state.currentReportId)}</p>
          <p>
            最近已截止期　
            {state.latestClosed ? periodLabel(state.latestClosed) : "暂无"}
          </p>
          <p>
            在预览页可将各期最新正式版设为当前周报。首次发布历史周报不会改变当前周报。
          </p>
          <History
            title="周报发布记录"
            items={state.history}
            describe={(p) => (
              <>
                {p.reportId !== undefined && (
                  <>该期正式版 {version(p.reportId)} · </>
                )}
                当前周报 {version(p.currentReportId)}
              </>
            )}
          />
        </>
      )}
    </section>
  );
}

export function ReportHistory({
  reports,
  request,
}: {
  reports: ReportRow[];
  request: Request;
}) {
  const [older, setOlder] = useState<ReportRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [more, setMore] = useState(true);
  const shown = [
    ...new Map([...reports, ...older].map((row) => [row.id, row])).values(),
  ];
  async function next() {
    setLoading(true);
    setError(false);
    try {
      const rows = await request<ReportRow[]>(
        "admin/reports?limit=100&offset=" + shown.length,
      );
      setOlder([...older, ...rows]);
      setMore(rows.length === 100);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }
  return (
    <div className="panel">
      {reports.length ? (
        shown.map((r) => (
          <div className="row report-row" key={r.id}>
            <div>
              <ReportDetails report={r} />
              <p className="muted">{r.id}</p>
            </div>
            <div>
              <span
                className={`badge ${r.published ? "succeeded" : r.review_status}`}
              >
                {reviewLabels[r.review_status]}
              </span>
              <a className="button secondary" href={"/preview/" + r.id}>
                预览报告
              </a>
            </div>
          </div>
        ))
      ) : (
        <p>暂无报告。完成数据同步、模型与系统指令配置后即可生成。</p>
      )}
      {error && <p role="alert">获取更早版本失败，请重试。</p>}
      {reports.length === 100 && more ? (
        <button
          className="queue-more"
          disabled={loading}
          onClick={() => void next()}
        >
          {loading ? "正在加载…" : "加载更早版本"}
        </button>
      ) : (
        reports.length >= 100 && (
          <p role="status">已显示全部 {shown.length} 个版本</p>
        )
      )}
    </div>
  );
}
