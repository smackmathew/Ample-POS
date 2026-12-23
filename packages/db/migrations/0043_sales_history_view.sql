-- Sales history page: managers can see every past sale, like owners. Roles
-- made from now on get it from the Manager template; this gives it to the
-- Manager role of businesses that already exist.
update roles set permissions = array_append(permissions, 'pos.history.read')
where key = 'manager' and is_system and not ('pos.history.read' = any (permissions));
