"use client";

import { useEffect, useState } from "react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader,
  AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import type { ActionResult } from "@/lib/action-result";
import { ENGINES, RESOLUTIONS } from "@/lib/playground";
import { DEFAULT_SETTINGS, TURNTABLE_SECONDS, type RenderSettings } from "@/lib/render-settings";

export type RenderEstimate = { costUsd: [number, number]; seconds: [number, number] };

const SELECT = "border-border bg-background h-8 w-full rounded-md border px-2 text-sm";
const usd = (n: number) => `$${n.toFixed(n < 0.01 ? 4 : 2)}`;
const time = (s: number) => (s >= 90 ? `${Math.round(s / 60)} min` : `${Math.round(s)} s`);
const range = (f: (n: number) => string, [a, b]: [number, number]) => (f(a) === f(b) ? f(a) : `${f(a)} to ${f(b)}`);

export function RenderDialog({ scene, busy, estimate, onRender }: {
  scene: string;
  busy: boolean;
  estimate: (s: RenderSettings) => Promise<ActionResult<RenderEstimate>>;
  onRender: (s: RenderSettings) => void;
}) {
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [quote, setQuote] = useState<{ for: RenderSettings; result: ActionResult<RenderEstimate> } | null>(null);
  const set = (p: Partial<RenderSettings>) => setSettings((s) => ({ ...s, ...p }));

  useEffect(() => {
    if (!open) return;
    let stale = false;
    estimate(settings).then((result) => { if (!stale) setQuote({ for: settings, result }); }, () => {});
    return () => { stale = true; };
    // `estimate` is a new closure on every parent render; only the choices matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, settings]);

  const result = quote?.for === settings ? quote.result : null;
  return (
    <AlertDialog open={open} onOpenChange={(o) => { setOpen(o); if (o) setQuote(null); }}>
      <AlertDialogTrigger asChild><Button disabled={busy}>Render</Button></AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Render {scene}</AlertDialogTitle>
          <AlertDialogDescription>The scene&apos;s own camera and lighting are used when it has them.</AlertDialogDescription>
        </AlertDialogHeader>
        <div className="grid grid-cols-2 gap-3">
          <Choice label="Output" value={settings.kind} onChange={(v) => set({ kind: v as RenderSettings["kind"] })}
            options={[["still", "Image"], ["turntable", `Turntable video, ${TURNTABLE_SECONDS} s`]]} />
          <Choice label="Size" value={settings.resolution.join("×")} onChange={(v) => set({ resolution: RESOLUTIONS.find((r) => r.label === v)!.value })}
            options={RESOLUTIONS.map((r) => [r.label, r.label])} />
          <Choice label="Quality" value={settings.quality} onChange={(v) => set({ quality: v as RenderSettings["quality"] })}
            options={[["draft", "Draft"], ["standard", "Standard"], ["final", "Final"]]} />
          <Choice label="Renderer" value={settings.engine} onChange={(v) => set({ engine: v as RenderSettings["engine"] })}
            options={ENGINES.map((e) => [e, e === "auto" ? "Automatic" : e])} />
          <label className="col-span-2 flex items-center gap-2 text-sm">
            <input type="checkbox" checked={settings.transparent} onChange={(e) => set({ transparent: e.target.checked })} />
            Transparent background
          </label>
        </div>
        <p className="text-muted-foreground min-h-5 text-sm" aria-live="polite">
          {!result ? "Estimating the cost…"
            : result.ok ? `About ${range(usd, result.data.costUsd)}, ready in ${range(time, result.data.seconds)}.`
            : <span className="text-destructive">{result.error.message}</span>}
        </p>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => onRender(settings)}>Render</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function Choice({ label, value, options, onChange }: { label: string; value: string; options: [string, string][]; onChange: (v: string) => void }) {
  return (
    <label className="block space-y-1">
      <span className="text-muted-foreground block text-xs">{label}</span>
      <select className={SELECT} value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
      </select>
    </label>
  );
}
