update tickets set status='OPEN', assignee_id=(select id from operators where email='demo.operator@local.test') where id='57b8261d-4528-4407-8203-a8d5aa74a562';
update conversations set mode='HUMAN_ACTIVE' where id='b3ec0386-b267-44b0-ba3a-762fac4d90ee';
select t.status, c.mode from tickets t join conversations c on c.id=t.conversation_id where t.id='57b8261d-4528-4407-8203-a8d5aa74a562';
