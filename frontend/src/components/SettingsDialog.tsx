import { useEffect, useState } from 'react';
import { listAudioInputs, subscribeDeviceChange } from '../lib/audio/devices';
import { DEFAULT_PTT_HOTKEY, normalizePttHotkey } from '../lib/settings';
import { useSettings } from '../viewmodels/useSettings';
import { Button } from './ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { Input } from './ui/input';
import { Label } from './ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from './ui/select';
import { Separator } from './ui/separator';

interface SettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hotkeyError?: string | null;
}

const DEFAULT_DEVICE_VALUE = 'default';

const PSEUDO_DEVICE_IDS = new Set([DEFAULT_DEVICE_VALUE, 'communications']);

function uniqueInputs(devices: MediaDeviceInfo[]): MediaDeviceInfo[] {
  const seen = new Set<string>();
  return devices.filter((device) => {
    if (device.deviceId.length === 0 || PSEUDO_DEVICE_IDS.has(device.deviceId) || seen.has(device.deviceId)) {
      return false;
    }
    seen.add(device.deviceId);
    return true;
  });
}

export function SettingsDialog({ open, onOpenChange, hotkeyError }: SettingsDialogProps) {
  const {
    settings,
    setInputGain,
    setInputDeviceId,
    setSoundEnabled,
    setDefaultChannel,
    setPttHotkey,
    reset,
  } = useSettings();
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [hotkeyDraft, setHotkeyDraft] = useState(settings.pttHotkey);

  useEffect(() => {
    let cancelled = false;
    const refresh = (): void => {
      void listAudioInputs().then((next) => {
        if (!cancelled) {
          setDevices(next);
        }
      });
    };
    refresh();
    const unsubscribe = subscribeDeviceChange(refresh);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const deviceItems: ReadonlyArray<{ value: string; label: string }> = [
    { value: DEFAULT_DEVICE_VALUE, label: 'System default' },
    ...uniqueInputs(devices).map((device, index) => ({
        value: device.deviceId,
        label: device.label || `Microphone ${index + 1}`,
      })),
  ];

  const gainPercent = Math.round(settings.inputGain * 100);
  const selectedDevice = settings.inputDeviceId ?? DEFAULT_DEVICE_VALUE;

  const applyHotkey = (): void => {
    const normalized = normalizePttHotkey(hotkeyDraft);
    setHotkeyDraft(normalized);
    setPttHotkey(normalized);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md border border-white/10 bg-neutral-900/90 text-neutral-100 backdrop-blur-xl sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-neutral-100">Settings</DialogTitle>
          <DialogDescription className="text-neutral-400">
            Audio, sound, your default channel, and the push-to-talk shortcut.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-5">
          <section className="space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-[0.2em] text-emerald-400">
              Audio
            </h3>
            <div className="space-y-2">
              <Label htmlFor="settings-input-device" className="text-neutral-200">
                Input device
              </Label>
              <Select
                value={selectedDevice}
                items={deviceItems}
                onValueChange={(value) => {
                  if (value === null) {
                    return;
                  }
                  setInputDeviceId(
                    value === DEFAULT_DEVICE_VALUE ? null : value,
                  );
                }}
              >
                <SelectTrigger
                  id="settings-input-device"
                  aria-label="Input device"
                  className="w-full border-neutral-700 bg-neutral-950 text-neutral-100"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {deviceItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label htmlFor="settings-input-gain" className="text-neutral-200">
                  Input gain
                </Label>
                <span className="text-xs tabular-nums text-neutral-400">
                  {gainPercent}%
                </span>
              </div>
              <Input
                id="settings-input-gain"
                type="range"
                min={0}
                max={200}
                step={1}
                value={gainPercent}
                aria-label="Input gain"
                onChange={(event) =>
                  setInputGain(Number(event.target.value) / 100)
                }
                className="h-1.5 cursor-pointer appearance-none rounded-full border-0 bg-neutral-700 px-0 accent-emerald-400"
              />
            </div>
          </section>

          <Separator className="bg-white/10" />

          <section className="space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-[0.2em] text-emerald-400">
              Sound
            </h3>
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm text-neutral-400">
                Connection chirp and push-to-talk clicks
              </p>
              <Button
                type="button"
                variant={settings.soundEnabled ? 'default' : 'outline'}
                aria-pressed={settings.soundEnabled}
                aria-label="Toggle UI sounds"
                onClick={() => setSoundEnabled(!settings.soundEnabled)}
                className={
                  settings.soundEnabled
                    ? 'bg-emerald-500 text-neutral-950 hover:bg-emerald-400'
                    : 'border-neutral-700 bg-neutral-950 text-neutral-200'
                }
              >
                {settings.soundEnabled ? 'Sound on' : 'Sound off'}
              </Button>
            </div>
          </section>

          <Separator className="bg-white/10" />

          <section className="space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-[0.2em] text-emerald-400">
              Channels
            </h3>
            <div className="space-y-2">
              <Label htmlFor="settings-default-channel" className="text-neutral-200">
                Default channel
              </Label>
              <Input
                id="settings-default-channel"
                value={settings.defaultChannel}
                autoComplete="off"
                spellCheck={false}
                placeholder="ch-1"
                className="border-neutral-700 bg-neutral-950 text-neutral-100 placeholder:text-neutral-500"
                onChange={(event) => setDefaultChannel(event.target.value)}
              />
            </div>
          </section>

          <Separator className="bg-white/10" />

          <section className="space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-[0.2em] text-emerald-400">
              Push to talk
            </h3>
            <div className="space-y-2">
              <Label htmlFor="settings-ptt-hotkey" className="text-neutral-200">
                Global shortcut
              </Label>
              <div className="flex gap-2">
                <Input
                  id="settings-ptt-hotkey"
                  value={hotkeyDraft}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="CommandOrControl+Shift+P"
                  aria-invalid={hotkeyError ? true : undefined}
                  aria-describedby="settings-ptt-hotkey-help"
                  className="border-neutral-700 bg-neutral-950 font-mono text-neutral-100 placeholder:text-neutral-500"
                  onChange={(event) => setHotkeyDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      applyHotkey();
                    }
                  }}
                />
                <Button
                  type="button"
                  onClick={applyHotkey}
                  className="bg-emerald-500 text-neutral-950 hover:bg-emerald-400"
                >
                  Apply
                </Button>
              </div>
              <p id="settings-ptt-hotkey-help" className="text-xs text-neutral-500">
                Use Tauri shortcut syntax such as CommandOrControl+Shift+P.
              </p>
              {hotkeyError ? (
                <p role="alert" className="text-xs text-red-300">
                  {hotkeyError}
                </p>
              ) : null}
            </div>
          </section>
        </div>

        <DialogFooter className="-mx-4 -mb-4 rounded-b-xl border-t border-white/10 bg-neutral-950/60 p-4">
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              reset();
              setHotkeyDraft(DEFAULT_PTT_HOTKEY);
            }}
            className="border-neutral-700 bg-neutral-950 text-neutral-200"
          >
            Reset
          </Button>
          <DialogClose
            render={
              <Button
                type="button"
                className="bg-emerald-500 text-neutral-950 hover:bg-emerald-400"
              />
            }
          >
            Done
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
