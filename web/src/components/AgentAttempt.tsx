import { useTranslation } from "react-i18next";
import type { AppleMatchResult } from "../types";

const CATALOG_NAMES = { vocadb: "VocaDB", utaitedb: "UtaiteDB", touhoudb: "TouhouDB" };

export default function AgentAttempt({ result }: { result: AppleMatchResult }) {
  const { t } = useTranslation("match");
  const attempt = result.agentAttempt;
  if (!attempt && result.selectionSource !== "agent") return null;
  const verdict = attempt?.review?.verdict;
  const identity = attempt?.assessment?.artistIdentity;
  const localIdentity = attempt?.assessment?.accountEvidence?.artistIdentity;
  const credit = identity?.catalogCredit ?? localIdentity?.catalogCredit;
  const anchored = [identity, localIdentity].some((item) => item?.status === "supported" && !!item.anchors?.length);
  let reason = attempt?.error ?? attempt?.reason;
  if (!attempt?.error && attempt?.outcome === "no_match") {
    if (attempt.absence) {
      reason = t(`agent.absence.${attempt.absence.scope}`, { stores: attempt.absence.storefronts.join(" / ").toUpperCase() });
    } else if (attempt.assessment?.accountAvailability === "unverified") {
      reason = t("agent.storeNotVerified");
    } else {
      reason = t(attempt.assessment ? "agent.identityNotVerified" : "agent.notVerified");
    }
  }
  const catalog = credit && Object.hasOwn(CATALOG_NAMES, credit.source) ? credit : undefined;
  return (
    <div className="mt-1 max-w-xl wrap-anywhere text-xs text-violet-200">
      {result.selectionSource === "agent" && <span className="mr-2 rounded bg-violet-500/20 px-1">{t("agent.source")}</span>}
      {attempt && (
        <>
          <span>{t(`agent.states.${attempt.outcome ?? attempt.status}`)}</span>
          {reason && <span className={attempt.error ? "text-red-200" : undefined}> · {reason}</span>}
          {(verdict || catalog || anchored || !!attempt.evidence?.length) && (
            <details className="mt-1 space-y-1 text-slate-400">
              <summary className="w-fit cursor-pointer rounded py-1 text-violet-300 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400">
                {t("agent.details")}
              </summary>
              {verdict && <p>{t("agent.review", { verdict: t(`agent.verdict.${verdict}`) })}</p>}
              {catalog && <p className="font-mono">{t("agent.catalogCredit", {
                source: CATALOG_NAMES[catalog.source], disc: catalog.disc, track: catalog.track,
                albumId: catalog.albumId, songId: catalog.songId,
              })}</p>}
              {anchored && <p>{t("agent.anchorsChecked")}</p>}
              {!!attempt.evidence?.length && (
                <p>{t("agent.evidence")}: <code className="font-mono">{attempt.evidence.join(", ")}</code></p>
              )}
            </details>
          )}
        </>
      )}
    </div>
  );
}
