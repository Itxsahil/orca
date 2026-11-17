import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';
import { ArrowLeftIcon, CheckIcon, CopyIcon } from 'lucide-react';
import type { VideoDetail } from '@repo/contract';
import { VideoStatus } from '@/components/video-status';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { formatBytes, formatDate, formatDuration } from '@/lib/format';
import { errorMessage } from '@/errors';
import { orpc } from '@/orpc';

export const Route = createFileRoute('/_app/_org/videos/$uid')({ component: VideoPage });

const BUSY = new Set<VideoDetail['state']>([
  'pendingupload',
  'downloading',
  'queued',
  'inprogress',
]);

function VideoPage() {
  const { org } = Route.useRouteContext();
  const { uid } = Route.useParams();
  const video = useQuery(
    orpc.videos.get.queryOptions({
      input: { orgId: org.id, uid },
      refetchInterval: (q) => (q.state.data && BUSY.has(q.state.data.state) ? 3000 : false),
    }),
  );
  const v = video.data;

  return (
    <main className="mx-auto grid w-full max-w-5xl gap-6 px-4 py-8 md:px-6">
      <div className="grid gap-2">
        <Link
          to="/videos"
          className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeftIcon className="size-4" />
          Videos
        </Link>
        <h1 className="truncate font-heading text-2xl font-semibold tracking-tight">
          {v ? (v.name ?? 'Untitled') : 'Video'}
        </h1>
      </div>

      {video.error && (
        <Alert variant="destructive">
          <AlertDescription>{errorMessage(video.error)}</AlertDescription>
        </Alert>
      )}
      {video.isPending && <p className="text-sm text-muted-foreground">Loading…</p>}

      {v && (
        <>
          <div className="grid gap-6 lg:grid-cols-[1.6fr_1fr]">
            <Player video={v} />
            <Details video={v} />
          </div>
          <Settings video={v} orgId={org.id} />
          <Embed video={v} />
        </>
      )}
    </main>
  );
}

function Player({ video }: { video: VideoDetail }) {
  return (
    <div className="aspect-video overflow-hidden rounded-xl border bg-black">
      {video.preview ? (
        <iframe
          title="Video player"
          src={video.preview.iframe}
          className="size-full"
          allow="accelerometer; gyroscope; autoplay; encrypted-media; picture-in-picture;"
          allowFullScreen
        />
      ) : (
        <div className="grid size-full place-items-center text-sm text-neutral-400">
          {video.state === 'error' ? (
            <p className="max-w-sm px-6 text-center">
              This video could not be processed.
              {video.errorReasonText && (
                <span className="mt-1 block text-neutral-500">{video.errorReasonText}</span>
              )}
            </p>
          ) : (
            <VideoStatus video={video} />
          )}
        </div>
      )}
    </div>
  );
}

function Details({ video }: { video: VideoDetail }) {
  const rows: [string, React.ReactNode][] = [
    ['Status', <VideoStatus key="s" video={video} />],
    ['Video ID', <CopyText key="id" value={video.uid} mono />],
    ['Duration', formatDuration(video.duration)],
    ['Resolution', video.width && video.height ? `${video.width} × ${video.height}` : '—'],
    ['Size', formatBytes(video.size)],
    ['Uploaded', formatDate(video.uploaded ?? video.created)],
  ];
  if (video.errorReasonCode) rows.splice(1, 0, ['Error', video.errorReasonCode]);
  return (
    <Card>
      <CardContent className="grid gap-3 text-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="flex items-center justify-between gap-4">
            <span className="text-muted-foreground">{label}</span>
            <span className="min-w-0 truncate text-right">{value}</span>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function Settings({ video, orgId }: { video: VideoDetail; orgId: string }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(video.name ?? '');
  const [signed, setSigned] = useState(video.requireSignedUrls);
  const [origins, setOrigins] = useState(video.allowedOrigins.join(', '));
  const [saved, setSaved] = useState(false);

  // Follow server changes (e.g. made through the API) while nothing is being edited.
  useEffect(() => {
    setName(video.name ?? '');
    setSigned(video.requireSignedUrls);
    setOrigins(video.allowedOrigins.join(', '));
  }, [video.name, video.requireSignedUrls, video.allowedOrigins]);

  const update = useMutation(
    orpc.videos.update.mutationOptions({
      onSuccess: (updated) => {
        queryClient.setQueryData(
          orpc.videos.get.queryKey({ input: { orgId, uid: video.uid } }),
          updated,
        );
        void queryClient.invalidateQueries({ queryKey: orpc.videos.list.key() });
        setSaved(true);
        setTimeout(() => setSaved(false), 2000);
      },
    }),
  );

  const submit = (e: FormEvent) => {
    e.preventDefault();
    update.mutate({
      orgId,
      uid: video.uid,
      name: name.trim() || undefined,
      requireSignedUrls: signed,
      allowedOrigins: origins
        .split(/[\s,]+/)
        .map((o) => o.trim())
        .filter(Boolean),
    });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Settings</CardTitle>
        <CardDescription>
          The same settings as Stream's API: name, signed URLs, allowed origins.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form className="grid gap-5" onSubmit={submit}>
          <div className="grid gap-2">
            <Label htmlFor="video-name">Name</Label>
            <Input
              id="video-name"
              value={name}
              maxLength={255}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="flex items-start justify-between gap-6">
            <div className="grid gap-1">
              <Label htmlFor="signed-urls">Require signed URLs</Label>
              <p className="text-sm text-muted-foreground">
                Only links with a valid token play. Create tokens with{' '}
                <code className="font-mono text-xs">POST /stream/{'{uid}'}/token</code> or your own
                signing key.
              </p>
            </div>
            <Switch id="signed-urls" checked={signed} onCheckedChange={setSigned} />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="allowed-origins">Allowed origins</Label>
            <Input
              id="allowed-origins"
              placeholder="example.com, *.example.com"
              value={origins}
              onChange={(e) => setOrigins(e.target.value)}
            />
            <p className="text-sm text-muted-foreground">
              Sites that may play this video. Empty means any site.
            </p>
          </div>
          {update.error && (
            <Alert variant="destructive">
              <AlertDescription>{errorMessage(update.error)}</AlertDescription>
            </Alert>
          )}
          <div>
            <Button type="submit" disabled={update.isPending}>
              {saved ? 'Saved' : 'Save'}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

function Embed({ video }: { video: VideoDetail }) {
  const embed = `<iframe src="${video.urls.iframe}" style="border: none; aspect-ratio: 16 / 9; width: 100%;" allow="accelerometer; gyroscope; autoplay; encrypted-media; picture-in-picture;" allowfullscreen="true"></iframe>`;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Embed and links</CardTitle>
        <CardDescription>
          {video.requireSignedUrls
            ? 'This video requires signed URLs: put a token in place of the video ID in these links.'
            : 'Use the embed code, or the HLS link with your own player.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <Field label="Embed code" value={embed} />
        <Field label="HLS manifest" value={video.urls.hls} />
        <Field label="Thumbnail" value={video.urls.thumbnail} />
      </CardContent>
    </Card>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid gap-1.5">
      <span className="text-sm font-medium">{label}</span>
      <div className="flex gap-2">
        <Input
          readOnly
          value={value}
          aria-label={label}
          className="font-mono text-xs"
          onFocus={(e) => e.target.select()}
        />
        <CopyButton value={value} label={label} />
      </div>
    </div>
  );
}

function CopyText({ value, mono }: { value: string; mono?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className={mono ? 'truncate font-mono text-xs' : 'truncate'}>{value}</span>
      <CopyButton value={value} label="video ID" size="icon-xs" variant="ghost" />
    </span>
  );
}

function CopyButton({
  value,
  label,
  size = 'icon',
  variant = 'outline',
}: {
  value: string;
  label: string;
  size?: 'icon' | 'icon-xs';
  variant?: 'outline' | 'ghost';
}) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant={variant}
      size={size}
      aria-label={`Copy ${label}`}
      onClick={async () => {
        await navigator.clipboard.writeText(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </Button>
  );
}
