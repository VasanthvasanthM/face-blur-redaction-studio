/**
 * Undo/redo over the region list.
 *
 * What is stored is the whole region array at each step, deep-copied, rather
 * than a diff or a command object. Regions are a few dozen small records at
 * the very most, so a snapshot costs nothing measurable, and the alternative
 * — replayable commands — has to get every inverse exactly right or undo
 * silently diverges from what the user saw. In an editor whose entire purpose
 * is to be trusted, "cheap and obviously correct" beats "clever".
 *
 * Pure: no DOM, so it runs under Node in `npm test`.
 */

/** Past this, the oldest states are dropped. Deep enough that nobody hits it. */
export const DEFAULT_LIMIT = 60;

const clone = (regions) => regions.map((r) => ({
  ...r,
  box: { ...r.box },
  color: Array.isArray(r.color) ? [...r.color] : r.color,
}));

export function createHistory(initial = [], limit = DEFAULT_LIMIT) {
  /** Every state, oldest first. `index` points at the current one. */
  let states = [clone(initial)];
  let index = 0;

  return {
    /**
     * Record a new state.
     *
     * Anything after the current position is discarded first — branching
     * undo histories are a research project, and every editor a user has
     * ever used throws the redo tail away.
     */
    push(regions) {
      states = states.slice(0, index + 1);
      states.push(clone(regions));
      if (states.length > limit) states.shift();
      index = states.length - 1;
    },

    /**
     * Replace the current state without creating an undo step.
     *
     * This is what a drag calls on every pointer move. Without it, dragging a
     * box thirty pixels would leave thirty entries in the history and undo
     * would become useless. The gesture pushes once, when it ends.
     */
    replace(regions) {
      states[index] = clone(regions);
    },

    undo() {
      if (index === 0) return null;
      index -= 1;
      return clone(states[index]);
    },

    redo() {
      if (index >= states.length - 1) return null;
      index += 1;
      return clone(states[index]);
    },

    current() {
      return clone(states[index]);
    },

    canUndo() {
      return index > 0;
    },

    canRedo() {
      return index < states.length - 1;
    },

    /** Start again from one state, as loading a new image does. */
    reset(regions = []) {
      states = [clone(regions)];
      index = 0;
    },

    get depth() {
      return states.length;
    },
  };
}
