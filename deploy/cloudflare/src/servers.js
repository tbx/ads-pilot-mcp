// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only

/** The operator's own server, or the one of a customer */
export const serverOf = (env, name) => env.SERVER.get(env.SERVER.idFromName(name ? `customer:${name}` : "server"));
export const directoryOf = (env) => env.DIRECTORY.get(env.DIRECTORY.idFromName("directory"));
