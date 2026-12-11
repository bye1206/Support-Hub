import { useId, useState } from "react";
import type { NotificationAlerts, NotificationSoundPreset } from "./notification-alerts";
import "./NotificationSettings.css";

const soundLabels = {
  locked: "Для включения звука нажмите «Проверить звук» или любую клавишу.",
  ready: "Звук готов к новым событиям.",
  blocked: "Браузер заблокировал звук. Нажмите «Проверить звук» для повторной попытки.",
  unsupported: "Этот браузер не поддерживает звук уведомлений.",
};
const desktopLabels = {
  default: "Разрешение браузера ещё не получено.",
  granted: "Разрешение браузера получено.",
  denied: "Уведомления запрещены. Измените разрешение в настройках сайта в браузере.",
  insecure: "Уведомления рабочего стола доступны только через HTTPS или на localhost.",
  unsupported: "Этот браузер не поддерживает уведомления рабочего стола.",
  error: "Не удалось включить уведомления. Проверьте разрешение и настройки браузера.",
};

export default function NotificationSettings({ alerts }: { alerts: NotificationAlerts }) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const desktopUnavailable = alerts.desktopStatus === "unsupported" || alerts.desktopStatus === "insecure";
  const desktopSummary = !alerts.settings.desktopEnabled ? "Рабочий стол: выключен в профиле"
    : alerts.desktopStatus === "granted" ? "Рабочий стол: включён"
    : alerts.desktopStatus === "default" ? "Рабочий стол: нужно разрешение"
    : alerts.desktopStatus === "denied" ? "Рабочий стол: запрещён браузером" : "Рабочий стол: недоступен";
  return <section className="notification-settings" aria-label="Настройки оповещений">
    <button type="button" className="notification-settings-toggle" aria-expanded={expanded} aria-controls={`${id}-body`} onClick={() => setExpanded(value => !value)}>
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 7h16M4 17h16M8 4v6M16 14v6" /></svg>
      <span>Настройки оповещений<small>{alerts.settings.volume === 0 ? "Без звука" : `Громкость ${alerts.settings.volume}%`} · {desktopSummary}</small></span>
      <svg className="notification-settings-chevron" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m6 9 6 6 6-6" /></svg>
    </button>
    <div className="notification-settings-body" id={`${id}-body`} hidden={!expanded}>
      <div className="notification-settings-volume">
        <label htmlFor={`${id}-volume`}>Громкость</label>
        <output htmlFor={`${id}-volume`}>{alerts.settings.volume === 0 ? "Без звука" : `${alerts.settings.volume}%`}</output>
        <input id={`${id}-volume`} type="range" min="0" max="100" step="1" value={alerts.settings.volume} aria-valuetext={alerts.settings.volume === 0 ? "Без звука" : `${alerts.settings.volume}%`} onChange={event => alerts.setVolume(Number(event.target.value))} />
      </div>
      <div className="notification-settings-sound">
        <label htmlFor={`${id}-preset`}>Мелодия</label>
        <select id={`${id}-preset`} value={alerts.settings.preset} onChange={event => alerts.setPreset(event.target.value as NotificationSoundPreset)}>
          <option value="classic">Классическая</option><option value="soft">Мягкий перезвон</option><option value="clear">Чёткий сигнал</option>
          <option value="exclusive-1">Эксклюзив 1</option><option value="exclusive-2">Эксклюзив 2</option><option value="exclusive-3">Эксклюзив 3</option><option value="exclusive-4">Эксклюзив 4</option><option value="exclusive-5">Эксклюзив 5</option>
        </select>
        <button type="button" onClick={alerts.previewSound} disabled={alerts.soundStatus === "unsupported"} aria-describedby={`${id}-sound-status`}>Проверить звук</button>
      </div>
      <p id={`${id}-sound-status`} role="status">{alerts.settings.volume === 0 ? "Звук выключен, в том числе при проверке. Увеличьте громкость." : soundLabels[alerts.soundStatus]}</p>
      <div className="notification-settings-desktop">
        <label className="notification-settings-check"><input type="checkbox" checked={alerts.settings.desktopEnabled} disabled={desktopUnavailable && !alerts.settings.desktopEnabled} onChange={event => alerts.setDesktopEnabled(event.target.checked)} aria-describedby={`${id}-desktop-status`} /><span>Уведомления рабочего стола</span></label>
        <p id={`${id}-desktop-status`} role="status">{desktopLabels[alerts.desktopStatus]}{alerts.desktopStatus === "granted" && !alerts.settings.desktopEnabled ? " Включите переключатель для этого профиля." : ""}</p>
        {alerts.settings.desktopEnabled && (alerts.desktopStatus === "default" || alerts.desktopStatus === "error") && <button type="button" disabled={alerts.requestingPermission} onClick={alerts.requestDesktopPermission}>{alerts.requestingPermission ? "Ожидание разрешения…" : "Разрешить в браузере"}</button>}
        <p>Настройка профиля: {alerts.settings.desktopEnabled ? "включена" : "выключена"}. Доставка возможна только с разрешением браузера, когда вкладка скрыта или окно не в фокусе. Без имён и текста сообщений, без системного звука.</p>
      </div>
      {alerts.persistenceBlocked && <p className="notification-settings-warning" role="status">Хранилище браузера недоступно. Настройки действуют в этой вкладке, но могут не сохраниться.</p>}
    </div>
  </section>;
}
