// Copyright (C) 2021-2026 Sourav K (souravkl11)
//
// Part of Raganork-MD, free software under the GNU General Public
// License with additional terms. See the LICENSE and NOTICE files.

const Base = require("./base");

class GroupUpdate extends Base {
  constructor(client, data) {
    super(client);
    if (data) this._patch(data);
  }

  _patch(data) {
    this.jid = data.id;
    this.action = data.action;
    this.participant = data.participants || [];

    // Baileys may identify an event author by LID and also provide the
    // corresponding phone-number JID / username separately.
    this.from = data.author || null;
    this.authorPn = data.authorPn || null;
    this.authorUsername = data.authorUsername || null;

    // Baileys does not guarantee a timestamp on this event. The handler
    // falls back to the time at which the event is received when absent.
    this.eventTimestamp = data.timestamp || data.messageTimestamp || null;

    return super._patch(data);
  }
}

module.exports = GroupUpdate;
