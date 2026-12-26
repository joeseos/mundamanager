import { NextResponse } from 'next/server';
import { asc, eq, sql } from 'drizzle-orm';
import { createClient } from '@/utils/supabase/server';
import { getAppDb, withUserWrite } from '@/utils/db/client';
import { profiles, userRoles } from '@/utils/db/schema';
import { checkAdmin, getAuthenticatedUser } from '@/utils/auth';
import { invalidateUser, invalidateUserPermissions } from '@/utils/cache-tags';
import { USER_ROLES } from '@/types/user-permissions';

/** Everyone on the Admin and Moderator teams. */
export async function GET() {
  const supabase = await createClient();

  try {
    const isAdmin = await checkAdmin(supabase);
    if (!isAdmin) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const holders = await getAppDb()
      .select({ id: profiles.id, username: profiles.username, user_role: userRoles.role })
      .from(userRoles)
      .innerJoin(profiles, eq(profiles.id, userRoles.user_id))
      .orderBy(asc(profiles.username));

    return NextResponse.json(holders);
  } catch (error) {
    console.error('Error fetching user roles:', error);
    return NextResponse.json({ error: 'Failed to fetch user roles' }, { status: 500 });
  }
}

/** Change one user's role. Body: { userId: string, role: 'user' | 'moderator' | 'admin' } */
export async function PATCH(request: Request) {
  const supabase = await createClient();

  try {
    const user = await getAuthenticatedUser(supabase).catch(() => null);
    if (!user || !(await checkAdmin(supabase, user))) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { userId, role } = await request.json();

    if (typeof userId !== 'string' || !USER_ROLES.includes(role)) {
      return NextResponse.json(
        { error: `userId and a role (${USER_ROLES.join(', ')}) are required` },
        { status: 400 }
      );
    }
    // Another admin has to do it, so nobody demotes themselves by mistake
    if (userId === user.id) {
      return NextResponse.json({ error: 'You cannot change your own role' }, { status: 400 });
    }

    // A normal user has no row. RLS lets only admins write user_roles.
    await withUserWrite(user.id, (tx) =>
      role === 'user'
        ? tx.delete(userRoles).where(eq(userRoles.user_id, userId))
        : tx
            .insert(userRoles)
            .values({ user_id: userId, role })
            .onConflictDoUpdate({ target: userRoles.user_id, set: { role, updated_at: sql`now()` } })
    );

    invalidateUser(userId);
    invalidateUserPermissions(userId);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error updating user role:', error);
    return NextResponse.json({ error: 'Failed to update user role' }, { status: 500 });
  }
}
