import type { FieldDef } from './server-settings';
import { t } from '../i18n';

const amount = (key: string, label: string, min: number, max: number | undefined, step = 1, extra: Partial<FieldDef> = {}): FieldDef => ({ key, label, kind: 'number', min, max, step, ...extra });

/** Live TV stream buffering, probing, and timeout settings (`/System/Configuration/encoding`). */
export const LIVE_TV_STREAM_FIELDS: FieldDef[] = [
    amount('LiveStreamKeepSeconds', t('Rewind buffer'), 0, 3600, 1, { unit: 'seconds', note: t('0 disables the rolling buffer and records into one growing file.') }),
    amount('LiveStreamProbeDelayMs', t('Probe delay'), 0, 30000, 100, { unit: 'ms', nullable: true, note: t('Default 500 ms.') }),
    amount('LiveStreamAnalyzeDurationMs', t('Analyze duration'), 0, 30000, 100, { unit: 'ms', nullable: true, note: t('Default 3000 ms. Raise if stream details are missing.') }),
    { key: 'LiveStreamProbeSize', label: t('Probe size'), kind: 'text', note: t('For example 10M. Empty uses the global FFmpeg probe size.') },
    amount('LiveStreamOpenTimeoutMs', t('Open timeout'), 0, 120000, 1000, { unit: 'ms', nullable: true, note: t('Default 30000 ms for shared M3U streams; 0 disables the deadline.') }),
    amount('LiveStreamReadTimeoutMs', t('Read idle timeout'), 0, 120000, 1000, { unit: 'ms', nullable: true, note: t('Default 15000 ms without upstream data before failing the stream; 0 disables the deadline.') }),
    amount('LiveStreamHlsReadyTimeoutMs', t('HLS ready timeout'), 0, 120000, 1000, { unit: 'ms', nullable: true, note: t('Default 15000 ms waiting for a live HLS segment; 0 disables the deadline.') }),
];
