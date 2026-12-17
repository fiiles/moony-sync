import { useState } from "preact/hooks";
import { api, type PersonAccess, type PersonDetail } from "../api";
import { dayInput, endOfDay } from "../format";
import { useAction } from "../hooks";
import { useI18n } from "../i18n";
import { ErrorNote } from "./ErrorNote";
import { Field } from "./Field";
import { Modal } from "./Modal";

const MIB = 1024 * 1024;
/** 2^50 bytes, the server's largest storage limit, in MiB. */
const MAX_QUOTA_MIB = 1_073_741_824;
const MAX_PROFILES = 100;

/** The three limits as typed; "" means none. null when any of them is not valid. */
export function parseAccessForm(until: string, quotaMib: string, profiles: string): PersonAccess | null {
  const u = until.trim();
  const q = quotaMib.trim();
  const m = profiles.trim();
  const validUntil = u === "" ? null : endOfDay(u);
  if (u !== "" && validUntil === null) return null;
  if (q !== "" && (!/^\d{1,10}$/.test(q) || Number(q) > MAX_QUOTA_MIB)) return null;
  if (m !== "" && (!/^\d{1,3}$/.test(m) || Number(m) < 1 || Number(m) > MAX_PROFILES)) return null;
  return { validUntil, quotaBytes: q === "" ? null : Number(q) * MIB, maxProfiles: m === "" ? null : Number(m) };
}

/** Valid until, storage limit and profile limit of one person. A storage limit that is not a whole
 *  number of MiB (set through the operator interface) is shown rounded down. */
export function AccessModal({ person, onClose, onSaved }: { person: PersonDetail; onClose(): void; onSaved(p: PersonDetail): void }) {
  const { t } = useI18n();
  const { busy, error, run } = useAction();
  const a = person.access;
  // The texts as first shown: a field the admin does not change keeps its exact stored value.
  const [initial] = useState(() => ({
    until: a.validUntil === null ? "" : dayInput(a.validUntil),
    quota: a.quotaBytes === null ? "" : String(Math.floor(a.quotaBytes / MIB)),
    profiles: a.maxProfiles === null ? "" : String(a.maxProfiles),
  }));
  const [until, setUntil] = useState(initial.until);
  const [quota, setQuota] = useState(initial.quota);
  const [profiles, setProfiles] = useState(initial.profiles);
  const [invalid, setInvalid] = useState(false);
  const edit = (set: (v: string) => void) => (v: string) => {
    set(v);
    setInvalid(false);
  };
  return (
    <Modal
      title={t("access.title", { name: person.name })}
      lead={t("access.lead")}
      onClose={onClose}
      busy={busy}
      onSubmit={async () => {
        const access = parseAccessForm(until, quota, profiles);
        if (!access) {
          setInvalid(true);
          return;
        }
        const keep: PersonAccess = {
          validUntil: until === initial.until ? a.validUntil : access.validUntil,
          quotaBytes: quota === initial.quota ? a.quotaBytes : access.quotaBytes,
          maxProfiles: profiles === initial.profiles ? a.maxProfiles : access.maxProfiles,
        };
        const r = await run(() => api.setAccess(person.id, keep));
        if (r.ok) onSaved(r.value);
      }}
      actions={
        <>
          <button type="button" class="btn" onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </button>
          <button type="submit" class="btn btn--primary" disabled={busy}>
            {t("common.save")}
          </button>
        </>
      }
    >
      <Field label={t("access.until")} hint={t("access.untilHint")} type="date" value={until} onValue={edit(setUntil)} />
      <Field label={t("access.quota")} hint={t("access.quotaHint")} value={quota} onValue={edit(setQuota)} mono inputMode="numeric" autocapitalize="off" spellcheck={false} />
      <Field label={t("access.profiles")} hint={t("access.profilesHint")} value={profiles} onValue={edit(setProfiles)} mono inputMode="numeric" autocapitalize="off" spellcheck={false} />
      <ErrorNote error={invalid ? null : error} extra={invalid ? t("access.invalid") : null} />
    </Modal>
  );
}
