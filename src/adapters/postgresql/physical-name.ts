/** PostgreSQL names must survive UTF-8 and the native name limit exactly.
 * Quoted whitespace is valid and must not be normalized as a logical alias. */
export function isPostgreSQLPhysicalName(value:unknown):value is string{
    return typeof value==='string'&&value.length>0&&!value.includes('\0')&&Buffer.byteLength(value)<=63&&Buffer.from(value).toString()===value;
}
