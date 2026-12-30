import { useState } from "react";
import { Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { AVATAR_EMOTIONS, type IkiAvatarData } from "@marinara-engine/shared";
import { useAvatarModelActions } from "../../../../hooks/use-avatar-models";
import { showConfirmDialog } from "../../../../lib/app-dialogs";
import type { AvatarKindSetupPanelProps } from "../../contract";
import {
  ExpressionBindings,
  ModelFileButton,
  ModelSection,
  MODEL_BUTTON_CLASS,
  modelErrorMessage,
} from "../../setup/ModelSetupControls";

export function IkiSetupPanel({ owner, config, onChanged }: AvatarKindSetupPanelProps) {
  const { t } = useTranslation();
  const [warnings, setWarnings] = useState<string[]>([]);
  const [pending, setPending] = useState<{ base: IkiAvatarData; data: IkiAvatarData } | null>(null);
  const { save, importFile, remove } = useAvatarModelActions(owner, onChanged, {
    importFile: {
      onSuccess(result) {
        setWarnings(result.warnings);
        toast.success(t("avatars.iki.imported"));
      },
      onError(error) {
        toast.error(modelErrorMessage(error, t("avatars.iki.importFailed")));
      },
    },
    save: {
      onError(error) {
        setPending(null);
        toast.error(modelErrorMessage(error, t("avatars.vrm.saveFailed")));
      },
    },
    remove: {
      onSuccess() {
        setWarnings([]);
        toast.success(t("avatars.iki.removed"));
      },
      onError(error) {
        toast.error(modelErrorMessage(error, t("avatars.vrm.removeFailed")));
      },
    },
  });
  const stored = config?.kinds.iki ?? null;
  const data = pending && pending.base === stored ? pending.data : stored;
  const busy = save.isPending || importFile.isPending || remove.isPending;
  const confirmRemove = async () => {
    if (
      await showConfirmDialog({
        title: t("avatars.iki.remove"),
        message: t("avatars.iki.removeConfirm"),
        confirmLabel: t("avatars.iki.remove"),
        tone: "destructive",
      })
    )
      remove.mutate("iki");
  };
  return (
    <div className="min-w-0 space-y-3" data-avatar-iki-setup>
      <ModelSection title={t("avatars.iki.title")} description={t("avatars.iki.description")}>
        <div className="flex flex-wrap gap-2">
          <ModelFileButton
            accept=".iki"
            label={t(data ? "avatars.iki.replace" : "avatars.iki.import")}
            busy={importFile.isPending}
            disabled={busy}
            onFile={(file) => importFile.mutate({ kind: "iki", file })}
          />
          {data ? (
            <button type="button" disabled={busy} onClick={() => void confirmRemove()} className={MODEL_BUTTON_CLASS}>
              <Trash2 size="0.75rem" className="text-[var(--destructive)]" />
              {t("avatars.iki.remove")}
            </button>
          ) : null}
        </div>
        {warnings.map((warning) => (
          <p key={warning} className="text-xs text-[var(--muted-foreground)]">
            {warning}
          </p>
        ))}
      </ModelSection>
      {data ? (
        <ModelSection title={t("avatars.iki.expressionsTitle")} description={t("avatars.iki.expressionsHelp")}>
          <ExpressionBindings
            data={data}
            slots={AVATAR_EMOTIONS}
            saving={busy}
            onChange={(expressionMap) => {
              const next = { ...data, expressionMap };
              if (stored) setPending({ base: stored, data: next });
              save.mutate({ kinds: { iki: next } });
            }}
          />
        </ModelSection>
      ) : null}
    </div>
  );
}
