import { CheckCircle2Icon, CircleDashedIcon, LoaderCircleIcon, XCircleIcon } from 'lucide-react';
import type { VideoSummary } from '@repo/contract';

/** A video's state in words, with live upload progress when this browser is uploading it. */
export function VideoStatus({
  video,
  localPct = null,
}: {
  video: VideoSummary;
  localPct?: number | null;
}) {
  const row = (Icon: typeof CheckCircle2Icon, text: string, spin = false, className = '') => (
    <span className={`inline-flex items-center gap-1.5 text-sm whitespace-nowrap ${className}`}>
      <Icon className={`size-4 ${spin ? 'animate-spin' : ''}`} />
      {text}
    </span>
  );
  switch (video.state) {
    case 'pendingupload': {
      const pct =
        localPct ??
        (video.size && video.uploadOffset
          ? Math.floor((video.uploadOffset / video.size) * 100)
          : null);
      return row(
        CircleDashedIcon,
        pct == null ? 'Waiting for upload' : `Uploading ${pct}%`,
        false,
        'text-muted-foreground',
      );
    }
    case 'downloading':
      return row(LoaderCircleIcon, 'Downloading', true);
    case 'queued':
      return row(CircleDashedIcon, 'Queued for encoding', false, 'text-muted-foreground');
    case 'inprogress':
      return row(
        LoaderCircleIcon,
        video.pctComplete == null ? 'Encoding' : `Encoding ${Math.floor(video.pctComplete)}%`,
        true,
      );
    case 'ready':
      return row(CheckCircle2Icon, 'Ready');
    case 'error':
      return (
        <span title={video.errorReasonText ?? undefined}>
          {row(XCircleIcon, 'Failed', false, 'text-destructive')}
        </span>
      );
  }
}
