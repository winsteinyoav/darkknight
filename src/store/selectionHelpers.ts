export interface SelectionModifiers {
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}

export interface MultiSelectionState {
  selectedPhotoId: string | null;
  selectedPhotoIds: string[];
  anchorPhotoId: string | null;
}

export function computeNextSelection(
  orderedPhotoIds: string[],
  current: MultiSelectionState,
  clickedId: string | null,
  modifiers?: SelectionModifiers
): MultiSelectionState {
  if (!clickedId) {
    return { selectedPhotoId: null, selectedPhotoIds: [], anchorPhotoId: null };
  }

  const isToggle = Boolean(modifiers?.ctrlKey || modifiers?.metaKey);
  const isRange = Boolean(modifiers?.shiftKey);

  if (isRange) {
    const anchor =
      current.anchorPhotoId ?? current.selectedPhotoId ?? clickedId;
    const anchorIdx = orderedPhotoIds.indexOf(anchor);
    const clickIdx = orderedPhotoIds.indexOf(clickedId);
    if (anchorIdx === -1 || clickIdx === -1) {
      return {
        selectedPhotoId: clickedId,
        selectedPhotoIds: [clickedId],
        anchorPhotoId: clickedId,
      };
    }
    const start = Math.min(anchorIdx, clickIdx);
    const end = Math.max(anchorIdx, clickIdx);
    return {
      selectedPhotoId: clickedId,
      selectedPhotoIds: orderedPhotoIds.slice(start, end + 1),
      anchorPhotoId: anchor,
    };
  }

  if (isToggle) {
    const existing = current.selectedPhotoIds.filter((id) =>
      orderedPhotoIds.includes(id)
    );
    const hasClicked = existing.includes(clickedId);
    if (hasClicked) {
      if (existing.length <= 1) {
        return {
          selectedPhotoId: clickedId,
          selectedPhotoIds: [clickedId],
          anchorPhotoId: clickedId,
        };
      }
      const nextIds = existing.filter((id) => id !== clickedId);
      const nextPrimary =
        current.selectedPhotoId === clickedId
          ? nextIds[nextIds.length - 1]
          : current.selectedPhotoId;
      return {
        selectedPhotoId: nextPrimary,
        selectedPhotoIds: nextIds,
        anchorPhotoId: nextPrimary,
      };
    }
    return {
      selectedPhotoId: clickedId,
      selectedPhotoIds: [...existing, clickedId],
      anchorPhotoId: clickedId,
    };
  }

  return {
    selectedPhotoId: clickedId,
    selectedPhotoIds: [clickedId],
    anchorPhotoId: clickedId,
  };
}

export function pickInitialCompareCandidate(
  orderedPhotoIds: string[],
  selectId: string | null,
  selectedPhotoIds: string[],
  currentCandidateId: string | null
): string | null {
  if (!selectId || orderedPhotoIds.length < 2) return null;

  if (selectedPhotoIds.length >= 2) {
    const multiOther = selectedPhotoIds.find(
      (id) => id !== selectId && orderedPhotoIds.includes(id)
    );
    if (multiOther) return multiOther;
  }

  if (
    currentCandidateId &&
    currentCandidateId !== selectId &&
    orderedPhotoIds.includes(currentCandidateId)
  ) {
    return currentCandidateId;
  }

  const selectIdx = orderedPhotoIds.indexOf(selectId);
  if (selectIdx === -1) {
    return orderedPhotoIds.find((id) => id !== selectId) ?? null;
  }
  return orderedPhotoIds[(selectIdx + 1) % orderedPhotoIds.length];
}

export function stepCompareCandidate(
  orderedPhotoIds: string[],
  selectId: string | null,
  currentCandidateId: string | null,
  delta: number
): string | null {
  const candidates = orderedPhotoIds.filter((id) => id !== selectId);
  if (candidates.length === 0) return null;
  const curIdx = currentCandidateId
    ? candidates.indexOf(currentCandidateId)
    : -1;
  if (curIdx === -1) {
    return delta >= 0 ? candidates[0] : candidates[candidates.length - 1];
  }
  const nextIdx =
    (((curIdx + delta) % candidates.length) + candidates.length) %
    candidates.length;
  return candidates[nextIdx];
}
