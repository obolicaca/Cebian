import {
  Zap,
  FileText,
  Languages,
  ListChecks,
  LayoutGrid,
  Globe,
  Bookmark,
  Search,
  Link,
  Image,
  Code,
  Pencil,
  MessageSquare,
  Brain,
  Lightbulb,
  BookOpen,
  ChartColumn,
  Star,
  Mail,
  Camera,
  Folder,
  Copy,
  ScanText,
  Table,
  Download,
  Sparkles,
} from 'lucide-react';
import type { Shortcut } from '@/lib/page-actions/ball';
export const icons = {
  Zap,
  FileText,
  Languages,
  ListChecks,
  LayoutGrid,
  Globe,
  Bookmark,
  Search,
  Link,
  Image,
  Code,
  Pencil,
  MessageSquare,
  Brain,
  Lightbulb,
  BookOpen,
  ChartColumn,
  Star,
  Mail,
  Camera,
  Folder,
  Copy,
  ScanText,
  Table,
  Download,
  Sparkles,
};
export function BallIcon({ action, size = 18 }: { action: Shortcut; size?: number }) {
  const name =
    (
      { summary: 'FileText', translate: 'Languages', extract: 'ListChecks', tabs: 'LayoutGrid' } as Record<
        string,
        string
      >
    )[action.id] ??
    action.icon ??
    'Zap';
  const Icon = Object.hasOwn(icons, name) ? icons[name as keyof typeof icons] : Zap;
  return <Icon size={size} aria-hidden />;
}
