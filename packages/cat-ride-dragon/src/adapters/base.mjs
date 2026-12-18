/**
 * Abstract base interface for execution adapters (e.g., CodexExecAdapter).
 * Zero external dependencies (Node.js built-ins only).
 */

export class DragonAdapter {
  /** @returns {string} */
  get name() {
    return 'base';
  }

  /** @returns {Promise<object>} */
  async doctor(_opts) {
    throw new Error(`${this.constructor.name}.doctor() is not implemented.`);
  }

  /** @returns {Promise<object>} */
  async exec(_opts) {
    throw new Error(`${this.constructor.name}.exec() is not implemented.`);
  }

  /** @returns {Promise<object>} */
  async resume(_opts) {
    throw new Error(`${this.constructor.name}.resume() is not implemented.`);
  }

  /** @returns {Promise<object>} */
  async deleteThread(_threadId, _opts) {
    throw new Error(`${this.constructor.name}.deleteThread() is not implemented.`);
  }
}
