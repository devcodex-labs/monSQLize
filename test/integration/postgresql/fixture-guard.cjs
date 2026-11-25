'use strict';
const {readFileSync}=require('node:fs');
const {resolve}=require('node:path');
const q=value=>'"'+value.replaceAll('"','""')+'"';
// Explicit test-administrator deployment, never a runtime connection hook.
async function prepareGuardRole(admin,role){
 const existing=await admin.query("SELECT oid FROM pg_catalog.pg_namespace WHERE nspname='monsqlize_guard'");
 if(!existing.rowCount)await admin.query(readFileSync(resolve(__dirname,'../../../packages/postgresql-guard/install.sql'),'utf8'));
 await admin.query('GRANT USAGE ON SCHEMA monsqlize_guard TO '+q(role));
 await admin.query('GRANT EXECUTE ON FUNCTION monsqlize_guard.authorize() TO '+q(role));
 const settings=(await admin.query('SELECT rolconfig FROM pg_catalog.pg_roles WHERE rolname=$1',[role])).rows[0]?.rolconfig??[];
 const previous=settings.find(setting=>setting.startsWith('session_preload_libraries='))?.slice('session_preload_libraries='.length)??'';
 const libraries=previous.split(',').map(value=>value.trim()).filter(Boolean);
 if(!libraries.includes('monsqlize_guard'))libraries.push('monsqlize_guard');
 await admin.query('ALTER ROLE '+q(role)+' SET session_preload_libraries='+"'"+libraries.join(',').replaceAll("'","''")+"'");
}
module.exports={prepareGuardRole};
