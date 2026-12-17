import { Camera, Download, KeyRound, Mail, Send, ShieldCheck, ShieldOff, SlidersHorizontal, Trash2, UserPlus } from "lucide-react"
import { Fragment, useRef, useState } from "react"
import { toast } from "sonner"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"
import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { AccessGrantPanel } from "@/components/users/AccessGrantPanel"
import { AddAccountDialog } from "@/components/users/AddAccountDialog"
import { EditUserDialog } from "@/components/users/EditUserDialog"
import { SendEmailDialog } from "@/components/users/SendEmailDialog"
import { SetPasswordDialog } from "@/components/users/SetPasswordDialog"
import { AVATAR_ACCEPT, uploadAvatarFile } from "@/lib/avatars"
import { exportUsersCsv } from "@/lib/userExport"
import { cn, errorMessage } from "@/lib/utils"
import { useAuth } from "@/hooks/useAuth"
import { useDeleteAccount } from "@/hooks/useAdminAccounts"
import { useProfilesQuery, useUpdateProfileAvatar, useUpdateProfileRole, useUpdateProfileStatus } from "@/hooks/useProfiles"
import type { AppUser, ProfileStatus, Role } from "@/types/user"

const ROLES: Role[] = ["Admin", "Editor", "Viewer"]

const STATUS_BADGE: Record<ProfileStatus, string> = {
  active: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  pending: "bg-amber-500/10 text-amber-700 dark:text-amber-300",
  disabled: "bg-muted text-muted-foreground",
}

/**
 * Account directory, imported from Supabase (public.profiles — see
 * supabase/profiles_setup.sql) rather than a Supabase-dashboard-only view of
 * just the signed-in account. Role edits here write back to that table; a DB
 * trigger enforces that only Admins can actually change a role.
 */
export default function UsersPage() {
  const { user, isAdmin, sendRecovery } = useAuth()
  const profilesQuery = useProfilesQuery()
  const updateRole = useUpdateProfileRole()
  const updateAvatar = useUpdateProfileAvatar()
  const updateStatus = useUpdateProfileStatus()
  const deleteAccount = useDeleteAccount()
  const [passwordTarget, setPasswordTarget] = useState<AppUser | null>(null)
  const [editTarget, setEditTarget] = useState<AppUser | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<AppUser | null>(null)
  const [addAccountOpen, setAddAccountOpen] = useState(false)
  const [sendingResetFor, setSendingResetFor] = useState<string | null>(null)
  const [pendingAvatarFor, setPendingAvatarFor] = useState<string | null>(null)
  // Which profile has its department/area checklist expanded, and whether that's
  // a first-time approval (also sets role + status) or editing an already-active
  // account's grants — see AccessGrantPanel.
  const [accessPanel, setAccessPanel] = useState<{ id: string; mode: "approve" | "edit" } | null>(null)
  const [emailDialog, setEmailDialog] = useState<{ mode: "single"; user: AppUser } | { mode: "compose" } | null>(null)
  const avatarInputRef = useRef<HTMLInputElement>(null)

  if (!user) return null

  const profiles = profilesQuery.data ?? []
  const pendingProfiles = profiles.filter((p) => p.status === "pending")
  const otherProfiles = profiles.filter((p) => p.status !== "pending")

  function handleStatusChange(p: AppUser, status: ProfileStatus, doneVerb?: string) {
    updateStatus.mutate(
      { id: p.id, status },
      {
        onSuccess: () =>
          toast.success(
            doneVerb ? `${p.name} ${doneVerb}.` : status === "disabled" ? `${p.name} disabled.` : `${p.name} re-enabled.`
          ),
        onError: (e) => toast.error(errorMessage(e, "Could not update account status.")),
      }
    )
  }

  function handleRoleChange(id: string, role: Role) {
    updateRole.mutate(
      { id, role },
      {
        onSuccess: () => toast.success("Role updated."),
        onError: (e) => toast.error(errorMessage(e, "Could not update role.")),
      }
    )
  }

  function handleDeleteConfirm() {
    if (!deleteTarget) return
    const name = deleteTarget.name
    deleteAccount.mutate(deleteTarget.id, {
      onSuccess: () => toast.success(`${name}'s account deleted.`),
      onError: (e) => toast.error(errorMessage(e, "Could not delete account.")),
    })
    setDeleteTarget(null)
  }

  async function handleSendReset(p: AppUser) {
    setSendingResetFor(p.id)
    const r = await sendRecovery(p.email)
    setSendingResetFor(null)
    if (r.ok) toast.success(`Password reset email sent to ${p.email}.`)
    else toast.error(r.error || "Could not send reset email.")
  }

  function triggerAvatarUpload(userId: string) {
    setPendingAvatarFor(userId)
    avatarInputRef.current?.click()
  }

  async function onAvatarFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    const targetId = pendingAvatarFor
    e.target.value = ""
    setPendingAvatarFor(null)
    if (!file || !targetId) return
    const r = await uploadAvatarFile(targetId, file)
    if (!r.ok) {
      toast.error(r.error)
      return
    }
    updateAvatar.mutate(
      { id: targetId, avatarUrl: r.url },
      {
        onSuccess: () => toast.success("Photo updated."),
        onError: (e) => toast.error(errorMessage(e, "Could not update photo.")),
      }
    )
  }

  return (
    <div className="grid grid-cols-1 gap-4">
      <div className="rounded-lg border bg-muted/40 p-3 text-sm text-muted-foreground">
        Sign-in is handled by real Supabase Auth — passwords are verified and stored server-side, never in this
        app's code.
      </div>

      <input ref={avatarInputRef} type="file" accept={AVATAR_ACCEPT} className="hidden" onChange={onAvatarFileChange} />

      <div className="rounded-lg border bg-card p-4">
        <h3 className="mb-3 text-sm font-semibold">Your Account</h3>
        <div className="flex items-center gap-3">
          <Avatar>
            {user.avatarUrl && <AvatarImage src={user.avatarUrl} alt={user.name} />}
            <AvatarFallback>{user.initials}</AvatarFallback>
          </Avatar>
          <div>
            <div className="font-medium">{user.name}</div>
            <div className="text-xs text-muted-foreground">{user.email}</div>
          </div>
        </div>
        <span className="mt-3 inline-flex rounded-full bg-muted px-2.5 py-1 text-xs font-medium">{user.role}</span>
      </div>

      {isAdmin && pendingProfiles.length > 0 && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-4">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold">
            <ShieldCheck className="size-4" /> Pending Approval
            <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-bold text-amber-700 dark:text-amber-300">
              {pendingProfiles.length}
            </span>
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            New sign-ups wait here — nothing they do reaches this app until you approve them with a role,
            department(s) and area(s) below.
          </p>
          <div className="mt-3 grid gap-3">
            {pendingProfiles.map((p) => (
              <div key={p.id} className="rounded-lg border bg-card p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Avatar className="size-7">
                      <AvatarFallback className="text-xs">{p.initials}</AvatarFallback>
                    </Avatar>
                    <button
                      type="button"
                      className="-m-1 cursor-pointer rounded-md p-1 text-left transition-colors hover:bg-muted/60"
                      title={`Edit ${p.name}'s details`}
                      onClick={() => setEditTarget(p)}
                    >
                      <div className="text-sm font-medium">{p.name}</div>
                      <div className="text-xs text-muted-foreground">{p.email}</div>
                    </button>
                  </div>
                  {accessPanel?.id !== p.id && (
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        className="text-destructive hover:text-destructive"
                        disabled={updateStatus.isPending}
                        title={`Disapprove ${p.name}'s sign-up. The account is disabled and can be re-enabled later.`}
                        onClick={() => handleStatusChange(p, "disabled", "disapproved")}
                      >
                        Disapprove
                      </Button>
                      <Button size="sm" onClick={() => setAccessPanel({ id: p.id, mode: "approve" })}>
                        Review &amp; Approve
                      </Button>
                    </div>
                  )}
                </div>
                {accessPanel?.id === p.id && (
                  <div className="mt-3">
                    <AccessGrantPanel
                      profile={p}
                      mode="approve"
                      onDone={() => setAccessPanel(null)}
                      onCancel={() => setAccessPanel(null)}
                    />
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="rounded-lg border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b p-4">
          <div>
            <h3 className="text-sm font-semibold">All Users</h3>
            <p className="text-xs text-muted-foreground">
              Imported from Supabase Auth. {isAdmin ? "Change a role below to save it back." : "Only Admins can change roles."}
            </p>
          </div>
          {isAdmin && (
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={profiles.length === 0}
                onClick={() => {
                  exportUsersCsv(profiles)
                  toast.success(`Exported ${profiles.length} user${profiles.length === 1 ? "" : "s"}.`)
                }}
              >
                <Download /> Export Users
              </Button>
              <Button size="sm" variant="outline" onClick={() => setEmailDialog({ mode: "compose" })}>
                <Mail /> Compose Email
              </Button>
              <Button size="sm" onClick={() => setAddAccountOpen(true)}>
                <UserPlus /> Add Account
              </Button>
            </div>
          )}
        </div>

        {profilesQuery.isLoading ? (
          <div className="grid gap-2 p-4">
            {Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className="h-12 w-full" />
            ))}
          </div>
        ) : profilesQuery.isError ? (
          <div className="p-6 text-sm text-destructive">
            Could not load users. Run <code>supabase/profiles_setup.sql</code> in your Supabase project's SQL
            Editor if you haven't yet, then reload.
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>User</TableHead>
                <TableHead>Department</TableHead>
                <TableHead>Designation</TableHead>
                <TableHead>Role</TableHead>
                <TableHead>Status</TableHead>
                {isAdmin && <TableHead></TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {otherProfiles.map((p) => {
                const isSelf = p.id === user.id
                const editingAccess = accessPanel?.id === p.id && accessPanel.mode === "edit"
                return (
                  <Fragment key={p.id}>
                  <TableRow>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <div className="group/row-photo relative">
                          <Avatar className="size-7">
                            {p.avatarUrl && <AvatarImage src={p.avatarUrl} alt={p.name} />}
                            <AvatarFallback className="text-xs">{p.initials}</AvatarFallback>
                          </Avatar>
                          {isAdmin && (
                            <button
                              type="button"
                              title={`Set ${p.name}'s photo`}
                              onClick={() => triggerAvatarUpload(p.id)}
                              className="absolute inset-0 flex items-center justify-center rounded-full bg-black/50 text-white opacity-0 transition-opacity group-hover/row-photo:opacity-100"
                            >
                              <Camera className="size-3" />
                            </button>
                          )}
                        </div>
                        {isAdmin || isSelf ? (
                          <button
                            type="button"
                            className="-m-1 cursor-pointer rounded-md p-1 text-left transition-colors hover:bg-muted/60"
                            title={`Edit ${p.name}'s details`}
                            onClick={() => setEditTarget(p)}
                          >
                            <div className="font-medium">
                              {p.name}
                              {isSelf && <span className="ml-1 text-xs text-muted-foreground">(you)</span>}
                            </div>
                            <div className="text-xs text-muted-foreground">{p.email}</div>
                          </button>
                        ) : (
                          <div>
                            <div className="font-medium">{p.name}</div>
                            <div className="text-xs text-muted-foreground">{p.email}</div>
                          </div>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="text-muted-foreground">{p.dept || "—"}</TableCell>
                    <TableCell className="text-muted-foreground">{p.designation || "—"}</TableCell>
                    <TableCell>
                      {isAdmin && !isSelf ? (
                        <Select value={p.role} onValueChange={(v) => handleRoleChange(p.id, v as Role)}>
                          <SelectTrigger className="w-28" title={`Change ${p.name}'s role`}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {ROLES.map((r) => (
                              <SelectItem key={r} value={r}>
                                {r}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ) : (
                        <span
                          className="inline-flex rounded-full bg-muted px-2 py-0.5 text-xs font-medium"
                          title={isSelf ? "You can't change your own role — ask another Admin." : undefined}
                        >
                          {p.role}
                        </span>
                      )}
                    </TableCell>
                    <TableCell>
                      <span className={cn("inline-flex rounded-full px-2 py-0.5 text-xs font-medium capitalize", STATUS_BADGE[p.status])}>
                        {p.status}
                      </span>
                    </TableCell>
                    {isAdmin && (
                      <TableCell>
                        {!isSelf && (
                          <div className="flex justify-end gap-1">
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-8"
                              title={`Edit ${p.name}'s department & area access`}
                              onClick={() => setAccessPanel(editingAccess ? null : { id: p.id, mode: "edit" })}
                            >
                              <SlidersHorizontal />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-8"
                              title={`Send ${p.name} an email`}
                              onClick={() => setEmailDialog({ mode: "single", user: p })}
                            >
                              <Mail />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-8"
                              title={`Email ${p.name} a password reset link`}
                              disabled={sendingResetFor === p.id}
                              onClick={() => handleSendReset(p)}
                            >
                              <Send />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-8"
                              title={`Set ${p.name}'s password directly`}
                              onClick={() => setPasswordTarget(p)}
                            >
                              <KeyRound />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              className={cn("size-8", p.status === "disabled" ? "text-emerald-600" : "text-destructive")}
                              title={p.status === "disabled" ? `Re-enable ${p.name}` : `Disable ${p.name}`}
                              disabled={updateStatus.isPending}
                              onClick={() => handleStatusChange(p, p.status === "disabled" ? "active" : "disabled")}
                            >
                              {p.status === "disabled" ? <ShieldCheck /> : <ShieldOff />}
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-8 text-destructive"
                              title={`Permanently delete ${p.name}'s account`}
                              onClick={() => setDeleteTarget(p)}
                            >
                              <Trash2 />
                            </Button>
                          </div>
                        )}
                      </TableCell>
                    )}
                  </TableRow>
                  {editingAccess && (
                    <TableRow>
                      <TableCell colSpan={isAdmin ? 6 : 5} className="bg-muted/20">
                        <AccessGrantPanel
                          profile={p}
                          mode="edit"
                          onDone={() => setAccessPanel(null)}
                          onCancel={() => setAccessPanel(null)}
                        />
                      </TableCell>
                    </TableRow>
                  )}
                  </Fragment>
                )
              })}
            </TableBody>
          </Table>
        )}
      </div>

      <div className="rounded-lg border bg-card p-4 text-sm leading-relaxed">
        <h3 className="mb-3 text-sm font-semibold">Adding Teammates</h3>
        <p>
          New teammates create their own account from the <b>Create an account</b> link on the sign-in screen
          (email + password), or an Admin can use <b>Add Account</b> above to create it for them. Either way, they
          can't sign in until an Admin approves them — approving picks their role plus which departments and
          sidebar areas they can access. Pending accounts show up above, in <b>Pending Approval</b>.
        </p>
        <p className="mt-2 text-muted-foreground">
          Roles used by this app: <b>Admin</b> (full access), <b>Editor</b> (add/edit/export), <b>Viewer</b>{" "}
          (export only).
        </p>
        {isAdmin && (
          <p className="mt-2 text-muted-foreground">
            <UserPlus className="inline size-3.5" /> Add Account and <Trash2 className="inline size-3.5" /> Delete
            (irreversible) require the <code>admin-create-user</code>/<code>admin-delete-user</code> Edge Functions
            — see their README.md files next to <code>supabase/functions/admin-set-password/</code>. Use{" "}
            <SlidersHorizontal className="inline size-3.5" /> to change an approved user's departments/areas,{" "}
            <Mail className="inline size-3.5" /> or <b>Compose Email</b> above to send a teammate (or several) a
            custom email, approving a pending sign-up also emails them automatically — both require the{" "}
            <code>send-email</code> Edge Function (AWS SES) — see{" "}
            <code>supabase/functions/send-email/README.md</code>. <Send className="inline size-3.5" /> emails a
            teammate a password reset link (Supabase's own auth email, no extra setup needed),{" "}
            <KeyRound className="inline size-3.5" /> sets a password for them directly (requires the{" "}
            <code>admin-set-password</code> Edge Function — see{" "}
            <code>supabase/functions/admin-set-password/README.md</code>), or{" "}
            <ShieldOff className="inline size-3.5" /> disables an account (and re-enables it later with the same
            button).
          </p>
        )}
      </div>

      <SetPasswordDialog user={passwordTarget} open={!!passwordTarget} onOpenChange={(v) => !v && setPasswordTarget(null)} />

      <EditUserDialog user={editTarget} open={!!editTarget} onOpenChange={(v) => !v && setEditTarget(null)} />

      <AddAccountDialog open={addAccountOpen} onOpenChange={setAddAccountOpen} />

      <SendEmailDialog
        open={!!emailDialog}
        onOpenChange={(v) => !v && setEmailDialog(null)}
        fixedRecipient={emailDialog?.mode === "single" ? emailDialog.user : undefined}
        allUsers={emailDialog?.mode === "compose" ? profiles : undefined}
      />

      <AlertDialog open={!!deleteTarget} onOpenChange={(v) => !v && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this account?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget &&
                `${deleteTarget.name} (${deleteTarget.email}) will be permanently deleted — this can't be undone. They won't be able to sign in again, and would need a brand new account.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleDeleteConfirm}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
