import { useEffect, useState } from "react";
import {
  LifecycleWipeError,
  fetchLifecycle,
  pauseLifecycle,
  resumeLifecycle,
  updateLifecycleDays,
} from "../api.js";
import type { LifecycleInfo, LifecycleRule, RuleImpact } from "../types.js";
import { dayHasArrived, formatDate, formatDay } from "../format.js";

/** Folders the backup tools write to; shown even when the bucket has no rule for them. */
const STANDARD_FOLDERS = ["diario", "fotos", "logs", "fisico", "verificacao"];

function folderOf(prefix: string): string {
  return prefix.replace(/\/+$/, "").split("/").pop() || prefix;
}

interface Row {
  prefix: string;
  folder: string;
  current: number | null;
}

function buildRows(rules: LifecycleRule[]): Row[] {
  const rows: Row[] = rules.map((r) => ({
    prefix: r.fileNamePrefix,
    folder: folderOf(r.fileNamePrefix),
    current: r.daysFromUploadingToHiding,
  }));
  for (const folder of STANDARD_FOLDERS) {
    if (!rows.some((r) => r.folder === folder)) rows.push({ prefix: `backups/${folder}/`, folder, current: null });
  }
  const order = (f: string) => {
    const i = STANDARD_FOLDERS.indexOf(f);
    return i === -1 ? STANDARD_FOLDERS.length : i;
  };
  return rows.sort((a, b) => order(a.folder) - order(b.folder) || a.prefix.localeCompare(b.prefix));
}

function ImpactList({ impact }: { impact: RuleImpact[] }) {
  return (
    <ul className="lifecycle-impact">
      {impact.map((i) => (
        <li key={i.fileNamePrefix} className={i.totalFiles > 0 && i.filesToHide === i.totalFiles ? "wipe" : ""}>
          <strong>{folderOf(i.fileNamePrefix)}</strong> ({i.days} dias):{" "}
          {i.totalFiles === 0
            ? "pasta vazia"
            : i.filesToHide === 0
              ? `nenhum dos ${i.totalFiles} arquivos é apagado`
              : `${i.filesToHide} de ${i.totalFiles} arquivo(s) serão apagados`}
          {i.newestUploadAt && <span className="muted"> · último envio {formatDate(i.newestUploadAt)}</span>}
        </li>
      ))}
    </ul>
  );
}

export function LifecycleModal({
  bucketId,
  bucketName,
  onClose,
  onChanged,
}: {
  bucketId: string;
  bucketName: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [info, setInfo] = useState<LifecycleInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [days, setDays] = useState<Record<string, string>>({});
  const [reason, setReason] = useState("Férias");
  const [expectedReturn, setExpectedReturn] = useState("");
  // A change that would wipe a whole folder, waiting for the operator to confirm.
  const [pendingWipe, setPendingWipe] = useState<{ error: LifecycleWipeError; retry: () => Promise<LifecycleInfo> } | null>(
    null,
  );

  function applyInfo(next: LifecycleInfo) {
    setInfo(next);
    setDays(
      Object.fromEntries(buildRows(next.rules).map((r) => [r.prefix, r.current === null ? "" : String(r.current)])),
    );
  }

  useEffect(() => {
    fetchLifecycle(bucketId)
      .then(applyInfo)
      .catch((err) => setError(err instanceof Error ? err.message : "Erro ao carregar"))
      .finally(() => setLoading(false));
  }, [bucketId]);

  async function run(action: () => Promise<LifecycleInfo>, forced: () => Promise<LifecycleInfo>, done: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    setPendingWipe(null);
    try {
      applyInfo(await action());
      setNotice(done);
      onChanged();
    } catch (err) {
      if (err instanceof LifecycleWipeError) setPendingWipe({ error: err, retry: forced });
      else setError(err instanceof Error ? err.message : "Erro na operação");
    } finally {
      setBusy(false);
    }
  }

  async function confirmWipe() {
    if (!pendingWipe) return;
    const retry = pendingWipe.retry;
    await run(retry, retry, "Feito.");
  }

  const rows = info ? buildRows(info.rules) : [];
  const changedDays: Record<string, number | null> = {};
  let invalid = false;
  for (const row of rows) {
    const raw = (days[row.prefix] ?? "").trim();
    const value = raw === "" ? null : Number(raw);
    if (value !== null && (!Number.isInteger(value) || value < 1)) invalid = true;
    if (value !== row.current) changedDays[row.prefix] = value;
  }
  const hasChanges = Object.keys(changedDays).length > 0;

  function saveDays() {
    run(
      () => updateLifecycleDays(bucketId, changedDays),
      () => updateLifecycleDays(bucketId, changedDays, true),
      "Dias atualizados no B2.",
    );
  }

  function pause() {
    const input = { reason, expectedReturn: expectedReturn || null };
    run(
      () => pauseLifecycle(bucketId, input),
      () => pauseLifecycle(bucketId, input),
      "Limpeza pausada. Nenhum backup deste bucket será apagado até retomar.",
    );
  }

  function resume() {
    run(
      () => resumeLifecycle(bucketId),
      () => resumeLifecycle(bucketId, true),
      "Limpeza retomada com as regras de antes da pausa.",
    );
  }

  const pause_ = info?.pause ?? null;
  const overdue = pause_?.expectedReturn ? dayHasArrived(pause_.expectedReturn) : false;

  return (
    <div
      className="modal-overlay"
      onClick={(e) => {
        // Opened on top of the file list: don't let the click close that one too.
        e.stopPropagation();
        if (!busy) onClose();
      }}
    >
      <div className="modal-panel restore-panel lifecycle-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>Limpeza automática · {bucketName}</h2>
          <button type="button" className="modal-close" onClick={onClose} aria-label="Fechar">
            ×
          </button>
        </div>

        <p className="restore-subtitle">
          O B2 apaga cada arquivo depois de N dias do envio (ele é escondido e some 1 dia depois). Pasta sem dias
          = nunca apaga.
        </p>

        {loading && <p>Carregando…</p>}
        {error && <p className="error">{error}</p>}
        {notice && <p className="test-ok">{notice}</p>}

        {pendingWipe && (
          <div className="overwrite-warning">
            <p>
              <strong>Atenção:</strong> {pendingWipe.error.message}.
            </p>
            <ImpactList impact={pendingWipe.error.impact} />
            <p>Se o cliente ainda não voltou a enviar backups, o bucket fica sem nenhuma cópia.</p>
            <div className="modal-footer">
              <button type="button" onClick={() => setPendingWipe(null)} disabled={busy}>
                Cancelar
              </button>
              <button type="button" className="btn-danger" onClick={confirmWipe} disabled={busy}>
                Continuar mesmo assim
              </button>
            </div>
          </div>
        )}

        {info && pause_ && (
          <>
            <div className={`lifecycle-paused${overdue ? " overdue" : ""}`}>
              <p>
                <strong>Limpeza pausada</strong> desde {formatDate(pause_.pausedAt)}
                {pause_.reason && <> · {pause_.reason}</>}
              </p>
              <p>
                Retorno previsto: {pause_.expectedReturn ? formatDay(pause_.expectedReturn) : "não informado"}
                {overdue && <strong> · já chegou, confira se voltaram a enviar backup</strong>}
              </p>
            </div>
            {info.resumeImpact && (
              <>
                <p className="lifecycle-section-title">Se retomar agora:</p>
                <ImpactList impact={info.resumeImpact} />
              </>
            )}
            <div className="modal-footer">
              <button type="button" className="btn-primary" onClick={resume} disabled={busy}>
                {busy ? "Aplicando…" : "Retomar limpeza"}
              </button>
            </div>
          </>
        )}

        {info && !pause_ && (
          <>
            <table className="file-table lifecycle-table">
              <thead>
                <tr>
                  <th>Pasta</th>
                  <th>Apagar após (dias)</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.prefix}>
                    <td>
                      <div className="bucket-row-title">{row.folder}</div>
                      <div className="bucket-row-subtitle">{row.prefix}</div>
                    </td>
                    <td>
                      <input
                        type="number"
                        min={1}
                        className="lifecycle-days"
                        value={days[row.prefix] ?? ""}
                        placeholder="não apaga"
                        onChange={(e) => setDays((d) => ({ ...d, [row.prefix]: e.target.value }))}
                        aria-label={`Dias para ${row.folder}`}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {invalid && <p className="error">Use números inteiros a partir de 1, ou deixe vazio para não apagar.</p>}
            <div className="modal-footer">
              <button type="button" className="btn-primary" onClick={saveDays} disabled={busy || !hasChanges || invalid}>
                {busy ? "Salvando…" : "Salvar dias"}
              </button>
            </div>

            <hr className="lifecycle-sep" />

            <p className="lifecycle-section-title">Pausar a limpeza (férias, servidor parado…)</p>
            <p className="restore-subtitle">
              Para de apagar diário, fotos, logs e físico, e recupera o que o B2 escondeu e ainda não apagou. A
              verificação continua como está. Ao retomar, as regras de agora voltam.
            </p>
            <div className="form-row">
              <label className="form-field form-field-grow">
                <span>Motivo</span>
                <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Férias" />
              </label>
              <label className="form-field">
                <span>Retorno previsto</span>
                <input type="date" value={expectedReturn} onChange={(e) => setExpectedReturn(e.target.value)} />
              </label>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn-warning" onClick={pause} disabled={busy}>
                {busy ? "Aplicando…" : "Pausar limpeza"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
