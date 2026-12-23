import { CircleHelp } from 'lucide-react';
import { ButtonLink, Empty } from '../components/ui.tsx';
import { useTitle } from '../lib/hooks.ts';

export function NotFoundPage() {
  useTitle('Not found');
  return (
    <Empty icon={CircleHelp} title="There is nothing here">
      <p className="text-muted">The page does not exist, or you do not have access to it.</p>
      <ButtonLink to="/">Go to servers</ButtonLink>
    </Empty>
  );
}
