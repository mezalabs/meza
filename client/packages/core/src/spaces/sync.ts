/**
 * Deciding what to refetch when a Space changes. Events carry only the new
 * revision and the IDs of affected folders; a gap in revisions means an
 * event was missed, so every open folder is refetched.
 */

export interface SpaceUpdate {
  revision: bigint;
  affectedFolderIds: string[];
  spaceChanged: boolean;
}

export interface SpaceRefetchPlan {
  refetchSpace: boolean;
  /** Open folders to refetch */
  folderIds: string[];
}

export function planSpaceRefetch(
  knownRevision: bigint | undefined,
  openFolderIds: readonly string[],
  update: SpaceUpdate,
): SpaceRefetchPlan {
  if (update.spaceChanged) {
    return { refetchSpace: true, folderIds: [...openFolderIds] };
  }
  // Already seen (or older, delivered late): nothing to do.
  if (knownRevision !== undefined && update.revision <= knownRevision) {
    return { refetchSpace: false, folderIds: [] };
  }
  const gap =
    knownRevision === undefined || update.revision > knownRevision + 1n;
  if (gap) {
    return { refetchSpace: true, folderIds: [...openFolderIds] };
  }
  const affected = new Set(update.affectedFolderIds);
  return {
    refetchSpace: false,
    folderIds: openFolderIds.filter((id) => affected.has(id)),
  };
}
