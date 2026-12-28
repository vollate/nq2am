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
  if (attempt?.outcome === "no_match") {
    if (attempt.absence) {
      reason = t(`agent.absence.${attempt.absence.scope}`, { stores: attempt.absence.storefronts.join(" / ").toUpperCase() });
    } else if (attempt.assessment?.accountAvailability === "unverified") {
      reason = t("agent.storeNotVerified");
    } else {
      reason = t(attempt.assessment ? "agent.identityNotVerified" : "agent.notVerified");
    }
  }
  return <div className="mt-1 max-w-xl break-words text-xs text-violet-200">
    {result.selectionSource === "agent" && <span className="mr-2 rounded bg-violet-500/20 px-1">{t("agent.source")}</span>}
    {attempt && <><span>{t(`agent.states.${attempt.outcome ?? attempt.status}`)}</span>
      {reason && <span> · {reason}</span>}
      {verdict && <span> · {t("agent.review", { verdict: t(`agent.verdict.${verdict}`) })}</span>}
      {credit && Object.hasOwn(CATALOG_NAMES, credit.source) && <span> · {t("agent.catalogCredit", {
        source: CATALOG_NAMES[credit.source], disc: credit.disc, track: credit.track,
        albumId: credit.albumId, songId: credit.songId,
      })}</span>}
      {anchored && <span> · {t("agent.anchorsChecked")}</span>}
      {!!attempt.evidence?.length && <div className="text-slate-500">{t("agent.evidence")}: {attempt.evidence.join(", ")}</div>}
    </>}
  </div>;
}
