import { EventEmitter } from "node:events";
import { db } from "../db/index.mjs";

class EventBus extends EventEmitter {
  publish(eventName, payload) {
    // Handlers run asynchronously, only after the publishing transaction commits (never for a
    // rolled-back change), and outside its context so they cannot join a finished transaction.
    db().afterCommit(() => {
      setImmediate(() => {
        this.emit(eventName, payload);
      });
    });
  }

  subscribe(eventName, handler) {
    this.on(eventName, handler);
  }

  unsubscribe(eventName, handler) {
    this.off(eventName, handler);
  }
}

export const eventBus = new EventBus();
export default eventBus;
