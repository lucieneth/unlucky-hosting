import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';
import { copyText } from '../lib/copy.ts';
import { toast } from './toasts.tsx';
import { Button, IconButton } from './ui.tsx';

export function CopyButton({ text, label, wide }: { text: string; label: string; wide?: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = () =>
    void copyText(text).then((ok) => {
      setCopied(ok);
      if (!ok) toast.bad('The browser did not allow copying. Select the text and copy it by hand.');
    });
  if (wide) return <Button icon={copied ? Check : Copy} onClick={copy}>{copied ? 'Copied' : label}</Button>;
  return <IconButton icon={copied ? Check : Copy} label={copied ? 'Copied' : label} onClick={copy} />;
}
