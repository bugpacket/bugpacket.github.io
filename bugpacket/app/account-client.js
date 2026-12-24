// BugPacket account client. Disabled by default: no UI should render a
// Google button unless isAccountEnabled() returns true in production
// config, and every API call rejects with "account_disabled" until then.
//
// Sign-in flow (once configured): load Google Identity Services with
// CONFIG.googleClientId, receive the ID token ("credential") in its
// callback, pass it to loginWithIdToken(). The Worker verifies it and
// sets an HttpOnly session cookie; this client never sees the session.
(function (root) {
  "use strict";
  var CONFIG = {
    apiBase: "https://bugpacket-api.pmg7661.workers.dev", // Worker subdomain (no trailing slash)
    googleClientId: "540620087529-t55u3ocp5um2cor7je0oa0alv8g42p1v.apps.googleusercontent.com"
  };

  function isAccountEnabled(config) {
    var c = config || CONFIG;
    return /^https:\/\//.test(c.apiBase || "") && /\.apps\.googleusercontent\.com$/.test(c.googleClientId || "");
  }

  function accountState(config) {
    return isAccountEnabled(config)
      ? { enabled: true, reason: "configured" }
      : { enabled: false, reason: "Google signup is not configured yet" };
  }

  function api(config, path, options) {
    var c = config || CONFIG;
    if (!isAccountEnabled(c)) return Promise.reject(new Error("account_disabled"));
    var opts = options || {};
    return fetch(c.apiBase.replace(/\/$/, "") + path, {
      method: opts.method || "GET",
      credentials: "include",
      headers: opts.body ? { "content-type": "application/json" } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var err = new Error(data.error || ("http_" + res.status));
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  // credential: the Google ID token from Google Identity Services.
  function loginWithIdToken(credential, config) {
    return api(config, "/auth/google", { method: "POST", body: { credential: credential } })
      .then(function (data) { return data.user; });
  }

  // Resolves to the signed-in user, or null when signed out (401).
  function me(config) {
    return api(config, "/me").then(
      function (data) { return data.user; },
      function (err) {
        if (err.status === 401) return null;
        throw err;
      }
    );
  }

  function logout(config) {
    return api(config, "/auth/logout", { method: "POST", body: {} });
  }

  // Deletes the account server-side. Does NOT cancel a Polar
  // subscription; the UI must send paying users to Polar to cancel first.
  function deleteAccount(config) {
    return api(config, "/account", { method: "DELETE" });
  }


  // ---- team workspaces (same disabled-until-configured gate)
  function listWorkspaces(config) { return api(config, "/workspaces"); }
  function createWorkspace(name, config) {
    return api(config, "/workspaces", { method: "POST", body: { name: name } });
  }
  function getWorkspace(id, config) { return api(config, "/workspaces/" + encodeURIComponent(id)); }
  function inviteToWorkspace(id, email, role, config) {
    return api(config, "/workspaces/" + encodeURIComponent(id) + "/invites",
      { method: "POST", body: { email: email, role: role || "member" } });
  }
  function acceptInvite(token, config) {
    return api(config, "/invites/accept", { method: "POST", body: { token: token } });
  }
  function listWorkspaceItems(id, query, config) {
    var qs = query ? "?" + new URLSearchParams(query).toString() : "";
    return api(config, "/workspaces/" + encodeURIComponent(id) + "/items" + qs);
  }
  function shareToWorkspace(id, item, config) {
    return api(config, "/workspaces/" + encodeURIComponent(id) + "/items",
      { method: "POST", body: item });
  }
  function updateWorkspaceItem(id, itemId, patch, config) {
    return api(config, "/workspaces/" + encodeURIComponent(id) + "/items/" + encodeURIComponent(itemId),
      { method: "PATCH", body: patch });
  }
  function commentOnItem(id, itemId, body, config) {
    return api(config, "/workspaces/" + encodeURIComponent(id) + "/items/" +
      encodeURIComponent(itemId) + "/comments", { method: "POST", body: { body: body } });
  }

  function renameWorkspace(id, name, config) {
    return api(config, "/workspaces/" + encodeURIComponent(id), { method: "PATCH", body: { name: name } });
  }
  function deleteWorkspace(id, config) {
    return api(config, "/workspaces/" + encodeURIComponent(id), { method: "DELETE" });
  }
  function revokeInvite(id, inviteId, config) {
    return api(config, "/workspaces/" + encodeURIComponent(id) + "/invites/" + encodeURIComponent(inviteId),
      { method: "DELETE" });
  }
  function changeMemberRole(id, userId, role, config) {
    return api(config, "/workspaces/" + encodeURIComponent(id) + "/members/" +
      encodeURIComponent(userId) + "/role", { method: "PATCH", body: { role: role } });
  }
  function removeMember(id, userId, config) {
    return api(config, "/workspaces/" + encodeURIComponent(id) + "/members/" + encodeURIComponent(userId),
      { method: "DELETE" });
  }
  function leaveWorkspace(id, config) {
    return api(config, "/workspaces/" + encodeURIComponent(id) + "/leave", { method: "POST", body: {} });
  }
  function transferWorkspace(id, userId, config) {
    return api(config, "/workspaces/" + encodeURIComponent(id) + "/transfer",
      { method: "POST", body: { user_id: userId } });
  }
  function deleteWorkspaceItem(id, itemId, config) {
    return api(config, "/workspaces/" + encodeURIComponent(id) + "/items/" + encodeURIComponent(itemId),
      { method: "DELETE" });
  }
  function listItemComments(id, itemId, config) {
    return api(config, "/workspaces/" + encodeURIComponent(id) + "/items/" +
      encodeURIComponent(itemId) + "/comments");
  }
  function workspaceActivity(id, config) {
    return api(config, "/workspaces/" + encodeURIComponent(id) + "/activity");
  }
  // Invite accept link for the operating app (token only ever in the hash).
  function inviteLink(token, origin) {
    var base = (origin || "https://ondalume.com") + "/bugpacket/app/";
    return base + "#invite=" + encodeURIComponent(token);
  }

  root.BugPacketAccountPrep = {
    CONFIG: CONFIG,
    isAccountEnabled: isAccountEnabled,
    accountState: accountState,
    loginWithIdToken: loginWithIdToken,
    me: me,
    logout: logout,
    deleteAccount: deleteAccount,
    listWorkspaces: listWorkspaces,
    createWorkspace: createWorkspace,
    getWorkspace: getWorkspace,
    inviteToWorkspace: inviteToWorkspace,
    acceptInvite: acceptInvite,
    listWorkspaceItems: listWorkspaceItems,
    shareToWorkspace: shareToWorkspace,
    updateWorkspaceItem: updateWorkspaceItem,
    commentOnItem: commentOnItem,
    renameWorkspace: renameWorkspace,
    deleteWorkspace: deleteWorkspace,
    revokeInvite: revokeInvite,
    changeMemberRole: changeMemberRole,
    removeMember: removeMember,
    leaveWorkspace: leaveWorkspace,
    transferWorkspace: transferWorkspace,
    deleteWorkspaceItem: deleteWorkspaceItem,
    listItemComments: listItemComments,
    workspaceActivity: workspaceActivity,
    inviteLink: inviteLink
  };
  if (typeof module !== "undefined" && module.exports) module.exports = root.BugPacketAccountPrep;
})(typeof self !== "undefined" ? self : globalThis);
