import { useState, useCallback } from 'react';
import { boardCollections } from '@/lib/boardCollections';
import type { User } from '@/types';
import { mapUser } from '../mappers';
import { sortUsersByDept } from '@/lib/department';

export function useMemberState() {
  const [users, setUsersInternal] = useState<User[]>([]);
  const [usersLoaded, setUsersLoaded] = useState(false);

  const setUsers = useCallback((u: User[]) => {
    setUsersInternal(sortUsersByDept(u));
    setUsersLoaded(true);
  }, []);

  const refreshUsers = useCallback(async () => {
    const { data } = await boardCollections.members();
    if (data) setUsers(data.map(mapUser));
  }, [setUsers]);

  return { users, setUsers, usersLoaded, refreshUsers };
}
