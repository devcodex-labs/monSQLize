import {createHash} from 'node:crypto';
import {createError} from '../../core/errors';
import {lexSql} from '../../core/query/sql-lex';

/** Parsed only from canonical SHOW CREATE of the already pinned current BASE.
 * This is a schema comparison, never an object identity or SQL authorization. */
export interface CurrentMySQLDefinition {
 readonly ddl:string;
 readonly physicalName:string;
 readonly engine:string;
 readonly signature:string;
}

export function currentMySQLDefinition(ddl:unknown,serverVersion:number,maxBytes:number):CurrentMySQLDefinition {
 if(typeof ddl!=='string')throw createError('MAPPING_INVALID','MySQL current table definition is unavailable');
 if(Buffer.byteLength(ddl,'utf8')>maxBytes)throw createError('RESOURCE_LIMIT','MySQL current table definition exceeds its metadata budget');
 const lex=lexSql(ddl,{backend:'mysql',serverVersion,characterSet:'utf8mb4',ansiQuotes:false,noBackslashEscapes:false});
 if(lex.issues.length||lex.boundaries.status!=='lexical'||lex.boundaries.statements.length!==1)throw createError('MAPPING_INVALID','MySQL current table definition cannot be compared completely');
 const tokens=lex.tokens.filter(token=>token.channel==='code');
 if(tokens[0]?.raw.toUpperCase()!=='CREATE'||tokens[1]?.raw.toUpperCase()!=='TABLE'
  ||tokens[2]?.kind!=='quoted-identifier'||tokens[3]?.raw!=='(')throw createError('MAPPING_INVALID','MySQL canonical BASE definition is required');
 let depth=0,closed=false,engine:string|undefined;
 const signature:string[]=[];
 for(let index=0;index<tokens.length;index++){
  const token=tokens[index]!;
  if(token.raw==='(')depth++;
  else if(token.raw===')'){if(--depth<0)throw createError('MAPPING_INVALID','MySQL table definition has unmatched parentheses');if(depth===0)closed=true;}
  if(closed&&depth===0&&token.kind==='word'){
   const name=token.raw.toUpperCase();
   if(name==='AUTO_INCREMENT'&&tokens[index+1]?.raw==='='&&tokens[index+2]?.kind==='number'){
    // Data inserts may advance this table option without changing the schema.
    // Column AUTO_INCREMENT remains inside the definition and is not removed.
    index+=2;continue;
   }
   if(name==='ENGINE'){
    if(engine!==undefined||tokens[index+1]?.raw!=='='||tokens[index+2]?.kind!=='word')throw createError('MAPPING_INVALID','MySQL current engine is ambiguous');
    engine=tokens[index+2]!.raw;
   }
  }
  signature.push(token.kind+'\0'+token.raw);
 }
 if(depth!==0||!closed||!engine)throw createError('MAPPING_INVALID','MySQL current engine or complete schema is unavailable');
 const physicalName=tokens[2]!.raw.slice(1,-1).replace(/``/g,'`');
 return Object.freeze({ddl,physicalName,engine,signature:createHash('sha256').update(signature.join('\0')).digest('hex')});
}

/** Storage shape only; the current BASE witness separately pins identity. */
export function mySQLStorageShape(ddl:string):string {
 const lex=lexSql(ddl,{backend:'mysql',serverVersion:80400,characterSet:'utf8mb4',ansiQuotes:false,noBackslashEscapes:false});
 if(lex.issues.length)throw createError('MAPPING_INVALID','MySQL storage definition cannot be compared');
 const tokens=lex.tokens.filter(token=>token.channel==='code'),opening=tokens.findIndex(token=>token.raw==='(');
 if(opening<3||tokens[0]?.raw.toUpperCase()!=='CREATE'||tokens[1]?.raw.toUpperCase()!=='TABLE')throw createError('MAPPING_INVALID','MySQL storage shape requires a TABLE declaration');
 return tokens.slice(opening).map(token=>token.kind==='word'?token.raw.toUpperCase():token.raw).join('\0');
}
