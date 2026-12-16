import { EventEmitter } from 'node:events';
import { Injectable } from '@nestjs/common';
import type { ChangeState } from '../generated/prisma/client.js';

export interface ChangeChanged {
  projectId: string;
  changeName: string;
  state: ChangeState;
  version: number;
}

export abstract class ChangeEventBus {
  abstract publish(event: ChangeChanged): void;
  abstract subscribe(
    projectId: string,
    listener: (event: ChangeChanged) => void,
  ): () => void;
}

@Injectable()
export class InMemoryChangeEventBus extends ChangeEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    super();
    this.emitter.setMaxListeners(0);
  }

  private key(projectId: string): string {
    return `project:${projectId}`;
  }

  publish(event: ChangeChanged): void {
    this.emitter.emit(this.key(event.projectId), event);
  }

  subscribe(projectId: string, listener: (event: ChangeChanged) => void): () => void {
    const key = this.key(projectId);
    this.emitter.on(key, listener);
    return () => {
      this.emitter.off(key, listener);
    };
  }

  listenerCount(projectId: string): number {
    return this.emitter.listenerCount(this.key(projectId));
  }
}
