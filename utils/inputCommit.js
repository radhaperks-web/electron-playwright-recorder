function createInputCommitHandler({ onCommit, onBlur, onEnter, shouldTrack }) {
  const activeEntries = new Map();

  const clearEntry = (entry) => {
    if (!entry) {
      return;
    }

    const tracked = activeEntries.get(entry);
    if (tracked) {
      if (tracked.timeoutId) {
        clearTimeout(tracked.timeoutId);
      }
      activeEntries.delete(entry);
    }
  };

  const commitValue = (entry) => {
    if (!entry || !shouldTrack(entry)) {
      return;
    }

    const value = entry.value ?? '';
    const lastValue = entry.__recorderLastCommittedValue ?? '';
    if (value === lastValue) {
      clearEntry(entry);
      return;
    }

    entry.__recorderLastCommittedValue = value;
    clearEntry(entry);
    if (onCommit) {
      onCommit(entry, value);
    }
  };

  const trackDraft = (entry) => {
    if (!entry || !shouldTrack(entry)) {
      return;
    }

    if (activeEntries.has(entry)) {
      const tracked = activeEntries.get(entry);
      if (tracked.timeoutId) {
        clearTimeout(tracked.timeoutId);
      }
    }

    activeEntries.set(entry, { timeoutId: null });
  };

  const handleInput = (entry) => {
    if (!entry || !shouldTrack(entry)) {
      return;
    }

    trackDraft(entry);
  };

  const handleBlur = (entry) => {
    if (!entry || !shouldTrack(entry)) {
      return;
    }

    clearEntry(entry);
    commitValue(entry);
    if (onBlur) {
      onBlur(entry);
    }
  };

  const handleEnter = (entry) => {
    if (!entry || !shouldTrack(entry)) {
      return;
    }

    clearEntry(entry);
    commitValue(entry);
    if (onEnter) {
      onEnter(entry);
    }
  };

  return {
    handleInput,
    handleBlur,
    handleEnter,
    commitValue,
    trackDraft,
    clearEntry,
  };
}

module.exports = { createInputCommitHandler };
