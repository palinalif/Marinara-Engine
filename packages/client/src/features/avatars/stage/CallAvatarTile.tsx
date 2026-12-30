// The call package hosts this tiny Engine entrypoint. The renderer/director stay in the Engine.
import { lazy, Suspense, useEffect, useMemo } from "react";
import { AVATAR_AGENT_IDS, type AvatarAgentId } from "@marinara-engine/shared";
import { useInstalledCapabilityPackages } from "../../../hooks/use-capability-packages";
import { useAvatarModelList } from "../../../hooks/use-avatar-models";
import type { MarinaraHostCallAvatarTileProps } from "../../../lib/marinara-host-contract";
import { selectStageAvatars } from "./avatar-stage-logic";

const Stage = lazy(() => import("./AvatarStage").then((module) => ({ default: module.AvatarStage })));

export function CallAvatarTile({
  chatId,
  characterId,
  name,
  listening,
  onStatusChange,
}: MarinaraHostCallAvatarTileProps) {
  const installed = useInstalledCapabilityPackages();
  const models = useAvatarModelList();
  // The call's explicit switch is its opt-in; the owner must still have a saved, enabled model and installed agent.
  const enabledAgentIds = useMemo(
    () =>
      AVATAR_AGENT_IDS.filter(
        (id): id is AvatarAgentId => !!installed.data?.some((item) => item.id === id && item.status === "active"),
      ),
    [installed.data],
  );
  const participants = useMemo(
    () => [{ owner: { ownerType: "character" as const, ownerId: characterId }, name }],
    [characterId, name],
  );
  const shown = selectStageAvatars(participants, models.data, enabledAgentIds);
  const loading = installed.isPending || models.isPending;
  const hasModel = shown.length > 0;
  useEffect(() => {
    if (!hasModel) onStatusChange(loading ? "loading" : "unavailable");
    else onStatusChange("loading");
  }, [hasModel, loading, characterId, onStatusChange]);
  if (!hasModel) return null;
  return (
    <Suspense fallback={null}>
      <Stage
        chatId={chatId}
        mode="call"
        participants={participants}
        enabledAgentIds={enabledAgentIds}
        callTile
        callListening={listening}
        onCallTileStatusChange={onStatusChange}
      />
    </Suspense>
  );
}
