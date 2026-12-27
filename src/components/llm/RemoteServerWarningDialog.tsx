'use client';

import { AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { PreparedServer } from '@/lib/llm/serverConnection';

export function RemoteServerWarningDialog(props: {
  server: PreparedServer | null;
  remember: boolean;
  disabled?: boolean;
  onRememberChange: (value: boolean) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Dialog open={props.server !== null} onOpenChange={open => { if (!open) props.onCancel(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <AlertTriangle className="w-5 h-5 text-amber-500" /> Remote Server Warning
          </DialogTitle>
          <DialogDescription asChild><div className="space-y-3 pt-4">
            <p>You&apos;re connecting to a remote server (<strong>{props.server?.baseUrl}</strong>).</p>
            <p>Your bank statements and financial data will be sent to this server for AI processing.</p>
            <p>Continue only if you trust this server and its administrator.</p>
          </div></DialogDescription>
        </DialogHeader>
        <DialogFooter className="flex-col sm:flex-row gap-2">
          <Button variant="outline" onClick={props.onCancel}>Cancel</Button>
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            <input type="checkbox" checked={props.remember} disabled={props.disabled}
              onChange={event => props.onRememberChange(event.target.checked)} />
            Don&apos;t show again for this URL
          </label>
          <Button onClick={props.onConfirm} disabled={props.disabled}>I Trust This Server</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
