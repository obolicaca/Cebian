import type { ModelIdentity } from '@/lib/persistence/storage';

export interface OnceTaskInput {
  name: string;
  instruction: string;
  when: number;
  model: ModelIdentity;
}

export interface OnceTask extends OnceTaskInput {
  id: string;
  sessionId: string;
  status: 'scheduled' | 'running' | 'success' | 'failed';
  startedAt?: number;
  endedAt?: number;
  result?: string;
}

export const createOnceMessage = 'cebian:create-once-task';
