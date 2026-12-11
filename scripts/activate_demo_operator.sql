update operators set is_active = true where email = 'demo.operator@local.test';
select email, is_active from operators where email = 'demo.operator@local.test';
