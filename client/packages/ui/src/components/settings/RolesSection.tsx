import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  CATEGORY_META,
  createRole,
  deleteRole,
  getEffectivePermissions,
  hasPermission,
  listRoles,
  PERMISSION_INFO,
  PERMISSIONS_BY_CATEGORY,
  type PermCategory,
  Permissions,
  updateRole,
  useAuthStore,
  useMemberStore,
  useRoleStore,
  useServerStore,
} from '@meza/core';
import {
  CaretRightIcon,
  CheckIcon,
  DotsSixVerticalIcon,
  LockSimpleIcon,
  MinusIcon,
} from '@phosphor-icons/react';
import {
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { roleColorHex } from '../../utils/color.ts';
import {
  buttonStyles,
  Callout,
  ConfirmDialog,
  SettingsPage,
  SwitchRow,
  useUnsavedChanges,
} from './SettingsPrimitives.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';
import {
  hasElevatedPermissions,
  selfAssignableToSend,
  selfAssignBlockReason,
} from './settingsRoles.ts';

const EMPTY_ROLES: never[] = [];

/** Order in which categories render. */
const CATEGORY_ORDER: PermCategory[] = [
  'general',
  'text',
  'voice',
  'moderation',
  'server',
];

/** Count the number of set permission bits (excluding ADMINISTRATOR granting all). */
function countPermissions(perms: bigint): number {
  let count = 0;
  for (const key of Object.keys(PERMISSION_INFO)) {
    const bit = Permissions[key as keyof typeof Permissions];
    if (bit !== undefined && (perms & bit) !== 0n) count++;
  }
  return count;
}

interface Role {
  id: string;
  name: string;
  color: number;
  permissions: bigint;
  position: number;
  isSelfAssignable: boolean;
}

interface RolesSectionProps {
  serverId: string;
}

export function RolesSection({ serverId }: RolesSectionProps) {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const userId = useAuthStore((s) => s.user?.id);
  const roles = useRoleStore((s) => s.byServer[serverId] ?? EMPTY_ROLES);
  const server = useServerStore((s) => s.servers[serverId]);
  const members = useMemberStore((s) => s.byServer[serverId]);
  const [showCreate, setShowCreate] = useState(false);
  const [expandedRoleId, setExpandedRoleId] = useState<string | null>(null);
  const [callerPermissions, setCallerPermissions] = useState<bigint>(0n);
  // The open editor's unsaved state, so switching roles can ask first.
  const [editorDirty, setEditorDirty] = useState(false);
  const [pendingExpand, setPendingExpand] = useState<{
    next: string | null;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Role | null>(null);
  const [reorderError, setReorderError] = useState('');

  // Drag snapshot: freeze role list during active drag to prevent gateway events
  // from corrupting dnd-kit state.
  const isDraggingRef = useRef(false);
  const dragSnapshotRef = useRef(roles);
  if (!isDraggingRef.current) {
    dragSnapshotRef.current = roles;
  }
  const displayRoles = isDraggingRef.current ? dragSnapshotRef.current : roles;

  const isOwner = server?.ownerId === userId;

  // Compute caller's max position from their own roles.
  const callerMaxPosition = useMemo(() => {
    if (isOwner) return Number.MAX_SAFE_INTEGER;
    if (!userId || !members) return -1;
    const me = members.find((m) => m.userId === userId);
    if (!me) return -1;
    let maxPos = -1;
    for (const role of roles) {
      if (me.roleIds.includes(role.id)) {
        maxPos = Math.max(maxPos, role.position);
      }
    }
    return maxPos;
  }, [isOwner, userId, members, roles]);

  // Split roles: draggable (non-@everyone, below caller) vs non-draggable.
  // Roles are sorted by position DESC from the store, so highest position first.
  const { draggableRoles, everyoneRole, aboveCallerRoles } = useMemo(() => {
    const draggable: typeof roles = [];
    const aboveCaller: typeof roles = [];
    let everyone: (typeof roles)[0] | null = null;

    for (const role of displayRoles) {
      if (role.id === serverId) {
        everyone = role;
      } else if (isOwner || role.position < callerMaxPosition) {
        draggable.push(role);
      } else {
        aboveCaller.push(role);
      }
    }

    return {
      draggableRoles: draggable,
      everyoneRole: everyone,
      aboveCallerRoles: aboveCaller,
    };
  }, [displayRoles, serverId, isOwner, callerMaxPosition]);

  const draggableIds = useMemo(
    () => draggableRoles.map((r) => r.id),
    [draggableRoles],
  );

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  useEffect(() => {
    if (!isAuthenticated || !serverId) return;
    listRoles(serverId, { maxAgeMs: 60_000 }).catch(() => {});
  }, [serverId, isAuthenticated]);

  // Fetch caller's effective permissions for escalation prevention.
  useEffect(() => {
    if (!isAuthenticated || !serverId) return;
    getEffectivePermissions(serverId)
      .then((perms) => setCallerPermissions(perms))
      .catch(() => {});
  }, [serverId, isAuthenticated]);

  function applyExpand(next: string | null) {
    setExpandedRoleId(next);
    setEditorDirty(false);
  }

  function toggleRole(roleId: string) {
    const next = expandedRoleId === roleId ? null : roleId;
    if (editorDirty) {
      setPendingExpand({ next });
      return;
    }
    applyExpand(next);
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    await deleteRole(deleteTarget.id);
    useRoleStore.getState().removeRole(serverId, deleteTarget.id);
    if (expandedRoleId === deleteTarget.id) applyExpand(null);
  }

  function handleDragStart() {
    isDraggingRef.current = true;
    dragSnapshotRef.current = roles;
  }

  function handleDragEnd(event: DragEndEvent) {
    isDraggingRef.current = false;

    const { active, over } = event;
    if (!over || active.id === over.id) return;

    // Compute new ordering from the drag result.
    const oldIndex = draggableIds.indexOf(active.id as string);
    const newIndex = draggableIds.indexOf(over.id as string);
    if (oldIndex === -1 || newIndex === -1) return;

    // Build new ordered list: roles are displayed highest-first (position DESC),
    // but the API expects lowest-first (index 0 = position 1).
    const reordered = [...draggableIds];
    reordered.splice(oldIndex, 1);
    reordered.splice(newIndex, 0, active.id as string);

    // API expects: index 0 = lowest position. Our display is position DESC,
    // so reverse to get lowest-first.
    const roleIdsForApi = [...reordered].reverse();

    setReorderError('');
    // The store reverts its optimistic order when the server refuses, without
    // throwing, so compare the result with what was asked for.
    void useRoleStore
      .getState()
      .reorderRoles(serverId, roleIdsForApi)
      .then(() => {
        const moved = new Set(reordered);
        const now = (useRoleStore.getState().byServer[serverId] ?? [])
          .filter((r) => moved.has(r.id))
          .map((r) => r.id);
        if (now.join() !== reordered.join()) {
          setReorderError("Couldn't save the new order. Try again.");
        }
      });
  }

  const rowProps = {
    serverId,
    callerPermissions,
    isOwner,
    onDirtyChange: setEditorDirty,
    onRequestDelete: setDeleteTarget,
  };

  return (
    <SettingsPage
      title="Roles"
      wide
      description="Members get the permissions of every role they have. Roles higher in the list outrank the ones below: people who manage roles can only edit, reorder and assign roles below their own highest role. Drag the handle to reorder."
      actions={
        <button
          type="button"
          onClick={() => setShowCreate(true)}
          disabled={showCreate}
          className={`${buttonStyles.primary} ${buttonStyles.small}`}
        >
          Create Role
        </button>
      }
    >
      {showCreate && (
        <div className="rounded-lg border border-border bg-bg-surface p-4">
          <RoleForm
            serverId={serverId}
            callerPermissions={callerPermissions}
            isOwner={isOwner}
            onCancel={() => setShowCreate(false)}
            onDone={() => setShowCreate(false)}
          />
        </div>
      )}

      {reorderError && <Callout tone="danger" title={reorderError} />}

      {roles.length === 0 && !showCreate && (
        <p className="text-sm text-text-muted">No roles yet.</p>
      )}

      <div className="flex flex-col gap-1">
        {aboveCallerRoles.map((role) => (
          <RoleRow
            key={role.id}
            role={role}
            isEveryone={false}
            canEdit={false}
            isExpanded={false}
            onToggle={() => {}}
            {...rowProps}
          />
        ))}

        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragStart={handleDragStart}
          onDragCancel={() => {
            isDraggingRef.current = false;
          }}
          onDragEnd={handleDragEnd}
        >
          <SortableContext
            items={draggableIds}
            strategy={verticalListSortingStrategy}
          >
            {draggableRoles.map((role) => (
              <SortableRoleRow
                key={role.id}
                role={role}
                isExpanded={expandedRoleId === role.id}
                onToggle={() => toggleRole(role.id)}
                {...rowProps}
              />
            ))}
          </SortableContext>
        </DndContext>

        {/* @everyone always at the bottom */}
        {everyoneRole && (
          <RoleRow
            role={everyoneRole}
            isEveryone={true}
            canEdit={true}
            isExpanded={expandedRoleId === everyoneRole.id}
            onToggle={() => toggleRole(everyoneRole.id)}
            {...rowProps}
          />
        )}
      </div>

      <ConfirmDialog
        open={pendingExpand !== null}
        onOpenChange={(open) => {
          if (!open) setPendingExpand(null);
        }}
        title="Discard unsaved changes?"
        description="The changes you made to this role haven't been saved."
        confirmLabel="Discard"
        onConfirm={() => {
          if (pendingExpand) applyExpand(pendingExpand.next);
          setPendingExpand(null);
        }}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={`Delete ${deleteTarget?.name ?? 'role'}?`}
        description="Everyone who has this role loses its permissions and color. This can't be undone."
        errorFallback="Couldn't delete the role."
        confirmLabel="Delete Role"
        onConfirm={confirmDelete}
      />
    </SettingsPage>
  );
}

/* ---------------------------------------------------------------------------
 * Role rows
 * --------------------------------------------------------------------------- */

interface RoleRowProps {
  role: Role;
  serverId: string;
  isEveryone: boolean;
  canEdit: boolean;
  isExpanded: boolean;
  onToggle: () => void;
  callerPermissions: bigint;
  isOwner: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onRequestDelete: (role: Role) => void;
  /** The drag handle, for roles the caller may reorder. */
  handle?: ReactNode;
}

function RoleRow({
  role,
  serverId,
  isEveryone,
  canEdit,
  isExpanded,
  onToggle,
  callerPermissions,
  isOwner,
  onDirtyChange,
  onRequestDelete,
  handle,
}: RoleRowProps) {
  const permCount = countPermissions(role.permissions);
  const editorId = useId();
  const label = isEveryone ? '@everyone' : role.name;

  const summary = (
    <>
      <span
        className="truncate text-sm font-medium"
        style={{ color: roleColorHex(role.color) }}
      >
        {label}
      </span>
      {isEveryone && (
        <span className="shrink-0 rounded bg-bg-elevated px-1.5 py-0.5 text-xs text-text-muted">
          default
        </span>
      )}
      <span className="shrink-0 rounded bg-accent-subtle px-1.5 py-0.5 text-xs text-accent">
        {permCount} {permCount === 1 ? 'permission' : 'permissions'}
      </span>
    </>
  );

  return (
    <div
      className={`rounded-md ${isExpanded ? 'bg-bg-surface' : 'hover:bg-bg-elevated/50'}`}
    >
      <div className="flex items-center gap-1 pr-2">
        {handle ?? <span className="w-7 shrink-0" aria-hidden="true" />}
        {canEdit ? (
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={isExpanded}
            aria-controls={isExpanded ? editorId : undefined}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-2 pr-2 text-left focus-visible:outline-2 focus-visible:outline-accent"
          >
            <CaretRightIcon
              size={16}
              className={`shrink-0 text-text-muted transition-transform ${isExpanded ? 'rotate-90' : ''}`}
              aria-hidden="true"
            />
            {summary}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2 py-2 pl-6">
            {summary}
          </div>
        )}
        {!canEdit && (
          <span className="ml-auto flex shrink-0 items-center gap-1 rounded bg-bg-elevated px-1.5 py-0.5 text-xs text-text-muted">
            <LockSimpleIcon size={12} aria-hidden="true" />
            Above your highest role
          </span>
        )}
      </div>

      {isExpanded && canEdit && (
        <div id={editorId} className="px-3 pt-1 pb-4 sm:pl-14">
          <RoleForm
            serverId={serverId}
            role={role}
            isEveryone={isEveryone}
            callerPermissions={callerPermissions}
            isOwner={isOwner}
            onDirtyChange={onDirtyChange}
            onDelete={isEveryone ? undefined : () => onRequestDelete(role)}
          />
        </div>
      )}
    </div>
  );
}

function SortableRoleRow(
  props: Omit<RoleRowProps, 'handle' | 'isEveryone' | 'canEdit'>,
) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: props.role.id });

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.5 : 1,
      }}
    >
      <RoleRow
        {...props}
        isEveryone={false}
        canEdit={true}
        handle={
          <button
            type="button"
            ref={setActivatorNodeRef}
            {...attributes}
            {...listeners}
            aria-label={`Move ${props.role.name}`}
            title="Drag to reorder (or focus and use Space, then the arrow keys)"
            className="flex h-8 w-7 shrink-0 cursor-grab touch-none items-center justify-center rounded-md text-text-subtle hover:text-text focus-visible:outline-2 focus-visible:outline-accent active:cursor-grabbing"
          >
            <DotsSixVerticalIcon size={16} weight="bold" aria-hidden="true" />
          </button>
        }
      />
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * PermissionToggle — grant / not granted (button-group style like overrides)
 * --------------------------------------------------------------------------- */

function PermissionToggle({
  granted,
  onChange,
  disabled,
  label,
}: {
  granted: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  function handleKeyDown(e: React.KeyboardEvent) {
    if (disabled) return;
    if (
      e.key === 'ArrowRight' ||
      e.key === 'ArrowDown' ||
      e.key === 'ArrowLeft' ||
      e.key === 'ArrowUp'
    ) {
      e.preventDefault();
      onChange(!granted);
    }
  }

  return (
    <div
      role="radiogroup"
      aria-label={`${label} permission`}
      className="flex items-center gap-0.5"
      onKeyDown={handleKeyDown}
    >
      {/* biome-ignore lint/a11y/useSemanticElements: toggle uses custom radio buttons for visual consistency with channel overrides */}
      <button
        type="button"
        role="radio"
        aria-checked={!granted}
        aria-label="Not granted"
        disabled={disabled}
        onClick={() => onChange(false)}
        className={`flex h-7 w-7 items-center justify-center rounded-l-md text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
          !granted
            ? 'bg-bg-elevated text-text'
            : 'bg-bg-elevated text-text-subtle hover:text-text'
        }`}
        tabIndex={!granted ? 0 : -1}
      >
        <MinusIcon size={14} aria-hidden="true" />
      </button>

      {/* biome-ignore lint/a11y/useSemanticElements: toggle uses custom radio buttons for visual consistency with channel overrides */}
      <button
        type="button"
        role="radio"
        aria-checked={granted}
        aria-label="Granted"
        disabled={disabled}
        onClick={() => onChange(true)}
        className={`flex h-7 w-7 items-center justify-center rounded-r-md text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
          granted
            ? 'bg-success/20 text-success'
            : 'bg-bg-elevated text-text-subtle hover:text-text'
        }`}
        tabIndex={granted ? 0 : -1}
      >
        <CheckIcon size={14} aria-hidden="true" />
      </button>
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * Role Form: create (inline Create button) or edit (unsaved-changes bar)
 * --------------------------------------------------------------------------- */

interface RoleFormProps {
  serverId: string;
  /** The role being edited; absent when creating one. */
  role?: Role;
  isEveryone?: boolean;
  callerPermissions: bigint;
  isOwner: boolean;
  /** Creating only: close the form. */
  onCancel?: () => void;
  onDone?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onDelete?: () => void;
}

function RoleForm({
  serverId,
  role,
  isEveryone = false,
  callerPermissions,
  isOwner,
  onCancel,
  onDone,
  onDirtyChange,
  onDelete,
}: RoleFormProps) {
  const initialName = role?.name ?? '';
  const initialColorHex = roleColorHex(role?.color ?? 0) ?? '#000000';
  const initialPermissions = role?.permissions ?? 0n;
  const initialIsSelfAssignable = role?.isSelfAssignable ?? false;

  const [name, setName] = useState(initialName);
  const [colorHex, setColorHex] = useState(initialColorHex);
  const [permissions, setPermissions] = useState(initialPermissions);
  const [isSelfAssignable, setIsSelfAssignable] = useState(
    initialIsSelfAssignable,
  );
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pendingAdminGrant, setPendingAdminGrant] = useState(false);
  const nameId = useId();
  const colorId = useId();

  const blockReason = isEveryone
    ? null
    : selfAssignBlockReason(permissions, callerPermissions, isOwner);
  // What a new role is created with: never self-assignable when blocked.
  const effectiveSelfAssignable = isSelfAssignable && blockReason === null;
  // What saving an existing role sends; undefined leaves it as stored.
  const selfAssignableUpdate =
    role === undefined || isEveryone
      ? undefined
      : selfAssignableToSend({
          stored: initialIsSelfAssignable,
          chosen: isSelfAssignable,
          blocked: blockReason !== null,
          permissionsChanged: permissions !== initialPermissions,
        });
  const shownSelfAssignable =
    role === undefined
      ? effectiveSelfAssignable
      : (selfAssignableUpdate ?? initialIsSelfAssignable);

  const dirty =
    role !== undefined &&
    (name !== initialName ||
      colorHex !== initialColorHex ||
      permissions !== initialPermissions ||
      selfAssignableUpdate !== undefined);
  const canSave = isEveryone || name.trim().length > 0;

  function reset() {
    setName(initialName);
    setColorHex(initialColorHex);
    setPermissions(initialPermissions);
    setIsSelfAssignable(initialIsSelfAssignable);
    setSubmitError(null);
  }

  useUnsavedChanges({
    dirty,
    saving: isSubmitting,
    canSave,
    error: submitError,
    onSave: () => void handleSubmit(),
    onReset: reset,
  });

  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  useEffect(() => {
    onDirtyChangeRef.current?.(dirty);
  }, [dirty]);

  function togglePermission(perm: bigint, granted: boolean) {
    // Granting ADMINISTRATOR asks first.
    if (
      granted &&
      perm === Permissions.ADMINISTRATOR &&
      (permissions & Permissions.ADMINISTRATOR) === 0n
    ) {
      setPendingAdminGrant(true);
      return;
    }
    setPermissions((prev) => (granted ? prev | perm : prev & ~perm));
  }

  /** Whether the caller has a given permission (for escalation prevention). */
  function callerHasPerm(perm: bigint): boolean {
    if (isOwner) return true;
    return hasPermission(callerPermissions, perm);
  }

  async function handleSubmit() {
    const trimmed = isEveryone ? initialName || '@everyone' : name.trim();
    if (!isEveryone && !trimmed) return;

    setSubmitError(null);
    setIsSubmitting(true);

    const color = parseInt(colorHex.slice(1), 16) || 0;

    try {
      if (role) {
        await updateRole(role.id, {
          name: isEveryone ? undefined : trimmed,
          permissions,
          color,
          isSelfAssignable: selfAssignableUpdate,
        });
      } else {
        await createRole(
          serverId,
          trimmed,
          permissions,
          color,
          effectiveSelfAssignable,
        );
      }
      onDone?.();
    } catch (err) {
      setSubmitError(
        settingsErrorMessage(
          err,
          role ? "Couldn't save the role." : "Couldn't create the role.",
        ),
      );
    } finally {
      setIsSubmitting(false);
    }
  }

  const hasAdmin = (permissions & Permissions.ADMINISTRATOR) !== 0n;

  return (
    <div className="flex flex-col gap-4">
      {isEveryone && (
        <p className="text-xs text-text-muted">
          Base permissions for every member of the server, whatever other roles
          they have.
        </p>
      )}

      {!isEveryone && (
        <div className="flex gap-3">
          <div className="flex-1">
            <label
              htmlFor={nameId}
              className="block text-sm font-medium text-text-muted"
            >
              Name
            </label>
            <input
              id={nameId}
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={isSubmitting}
              placeholder="Role name"
              className="mt-1 w-full rounded-md border border-border bg-bg-surface px-3 py-1.5 text-sm text-text placeholder:text-text-subtle focus:border-accent focus:outline-none disabled:opacity-50"
            />
          </div>
          <div>
            <label
              htmlFor={colorId}
              className="block text-sm font-medium text-text-muted"
            >
              Color
            </label>
            <input
              id={colorId}
              type="color"
              value={colorHex}
              onChange={(e) => setColorHex(e.target.value)}
              disabled={isSubmitting}
              className="mt-1 h-[34px] w-12 cursor-pointer rounded-md border border-border bg-bg-surface"
            />
          </div>
        </div>
      )}

      {!isEveryone && (
        <div className="space-y-2">
          <SwitchRow
            label="Let members give themselves this role"
            description={
              blockReason === 'admin'
                ? "Roles with Administrator can't be self-assigned."
                : blockReason === 'exceeds'
                  ? 'This role has permissions you don’t have, so you can’t let members give it to themselves.'
                  : 'Members can pick it during onboarding.'
            }
            checked={shownSelfAssignable}
            onChange={setIsSelfAssignable}
            disabled={isSubmitting || blockReason !== null}
          />
          {shownSelfAssignable && hasElevatedPermissions(permissions) && (
            <Callout tone="warning" title="Anyone can take these permissions">
              This role can moderate or manage the server, and any member can
              give it to themselves.
            </Callout>
          )}
        </div>
      )}

      {hasAdmin && (
        <Callout tone="warning" title="Administrator">
          Members with this role have every permission and ignore channel
          permission settings.
        </Callout>
      )}

      <div>
        <span className="block text-sm font-medium text-text-muted">
          Permissions
        </span>
        <div className="mt-2 flex flex-col gap-1">
          {CATEGORY_ORDER.map((cat) => (
            <PermissionCategory
              key={cat}
              category={cat}
              permissions={permissions}
              onToggle={togglePermission}
              callerHasPerm={callerHasPerm}
              disabled={isSubmitting}
            />
          ))}
        </div>
      </div>

      {/* Editing saves through the shell's unsaved-changes bar, which shows
          the error; creating has its own buttons. */}
      {submitError && !role && (
        <p className="text-sm text-error" role="alert">
          {submitError}
        </p>
      )}

      {(!role || onDelete) && (
        <div className="flex items-center justify-between gap-2">
          <div>
            {role && onDelete && (
              <button
                type="button"
                onClick={onDelete}
                disabled={isSubmitting}
                className={buttonStyles.dangerGhost}
              >
                Delete Role
              </button>
            )}
          </div>
          {!role && (
            <div className="flex gap-2">
              <button
                type="button"
                onClick={onCancel}
                disabled={isSubmitting}
                className={buttonStyles.ghost}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSubmit}
                disabled={isSubmitting || !canSave}
                className={buttonStyles.primary}
              >
                {isSubmitting ? 'Creating…' : 'Create'}
              </button>
            </div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={pendingAdminGrant}
        onOpenChange={setPendingAdminGrant}
        title="Grant Administrator?"
        description="Members with this role get every permission, including ones added later, and ignore channel permission settings. Only give it to people you fully trust."
        confirmLabel="Grant Administrator"
        onConfirm={() => {
          setPermissions((prev) => prev | Permissions.ADMINISTRATOR);
        }}
      />
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * Permission Category (collapsible <details>, borderless)
 * --------------------------------------------------------------------------- */

function PermissionCategory({
  category,
  permissions,
  onToggle,
  callerHasPerm,
  disabled,
}: {
  category: PermCategory;
  permissions: bigint;
  onToggle: (perm: bigint, granted: boolean) => void;
  callerHasPerm: (perm: bigint) => boolean;
  disabled: boolean;
}) {
  const meta = CATEGORY_META[category];
  const permKeys = PERMISSIONS_BY_CATEGORY[category];
  const grantedCount = permKeys.filter((key) => {
    const bit = Permissions[key as keyof typeof Permissions];
    return bit !== undefined && (permissions & bit) !== 0n;
  }).length;

  return (
    <details className="group">
      <summary className="flex cursor-pointer select-none items-center gap-2 py-2 text-sm font-medium text-text">
        <CaretRightIcon
          size={16}
          className="shrink-0 text-text-muted transition-transform group-open:rotate-90"
          aria-hidden="true"
        />
        <span>{meta.label}</span>
        <span className="text-xs font-normal text-text-subtle">
          {grantedCount} of {permKeys.length} granted
        </span>
      </summary>
      <div className="flex flex-col gap-0.5 pb-1 pl-6">
        {permKeys.map((key) => {
          const info = PERMISSION_INFO[key];
          const bit = Permissions[key as keyof typeof Permissions];
          if (!info || bit === undefined) return null;
          const isGranted = (permissions & bit) !== 0n;
          const canToggle = callerHasPerm(bit);

          return (
            <div
              key={key}
              className="flex items-center justify-between rounded-md px-2 py-2"
            >
              <div className={`flex-1 pr-4 ${canToggle ? '' : 'opacity-60'}`}>
                <div className="text-sm font-medium text-text">{info.name}</div>
                <div className="text-xs text-text-muted">
                  {info.description}
                </div>
                {!canToggle && (
                  <div className="mt-0.5 text-xs text-text-subtle">
                    You can’t change this because you don’t have it yourself.
                  </div>
                )}
              </div>
              <PermissionToggle
                granted={isGranted}
                onChange={(next) => onToggle(bit, next)}
                disabled={disabled || !canToggle}
                label={info.name}
              />
            </div>
          );
        })}
      </div>
    </details>
  );
}
