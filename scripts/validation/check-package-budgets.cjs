#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const policy = require('../../config/package-budget.json');
const failures = [];

for (const [relativePath, maximumBytes] of Object.entries(policy.artifacts)) {
    const absolutePath = path.join(root, relativePath);
    if (!fs.existsSync(absolutePath)) {
        failures.push(`${relativePath}: missing`);
        continue;
    }
    const bytes = fs.statSync(absolutePath).size;
    console.log(`[package-budget] ${relativePath}: ${bytes}/${maximumBytes} bytes`);
    if (bytes > maximumBytes) failures.push(`${relativePath}: ${bytes} > ${maximumBytes}`);
}

for (const [name, group] of Object.entries(policy.groups ?? {})) {
    const files = group.files.map(file => path.join(root, file));
    if (files.some(file => !fs.existsSync(file))) {
        failures.push(`${name}: missing grouped asset`);
        continue;
    }
    const bytes = files.reduce((total, file) => total + fs.statSync(file).size, 0);
    console.log(`[package-budget] ${name} total: ${bytes}/${group.maximumBytes} bytes`);
    if (bytes > group.maximumBytes) failures.push(`${name}: ${bytes} > ${group.maximumBytes}`);
}

if (failures.length > 0) {
    console.error('[package-budget] failed:');
    failures.forEach((failure) => console.error(`  - ${failure}`));
    process.exit(1);
}
