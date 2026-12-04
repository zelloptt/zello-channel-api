const Emitter = require('./emitter');
const Promise = require('q');
const Constants = require('./constants');
const Utils = require('./utils');

// Only an open socket takes data: sending on one still connecting throws.
const isOpen = (socket) => !!socket && socket.readyState === WebSocket.OPEN;

const MIN_HEARTBEAT_INTERVAL_MS = 10 * 1000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30 * 1000;

const isChannelName = (value) => typeof value === 'string' && value.length > 0;

// The dispatch methods take an optional channel before the optional callback:
// method(args..., 'Channel', cb), method(args..., cb), or method(args...).
const parseChannelOrCallback = (channelOrCallback, userCallback) => {
  if (Utils.isFunction(channelOrCallback)) {
    return {channel: undefined, callback: channelOrCallback};
  }
  return {
    channel: isChannelName(channelOrCallback) ? channelOrCallback : undefined,
    callback: userCallback
  };
};

/**
 * @classdesc Session class to start a session with the Zello server and interact with it using
 * the <a href="https://github.com/zelloptt/zello-channel-api">Zello Channel API</a>
 * @example
 var session = new ZCC.Session({
  serverUrl: 'wss://zellowork.io/ws/[yournetworkname]',
  username: [username],
  password: [password],
  channel: [channel],
  authToken: [authToken],
  tokenVersion: [tokenVersion],
  maxConnectAttempts: 5,
  connectRetryTimeoutMs: 1000,
  connectTimeoutMs: 60000,
  autoSendAudio: true,
  noPersistentPlayer: false,
  muteIncomingAudio: false,
  language: 'en',
  features: {
    transcriptions: true,
    profiles: true
  }
);
 **/
class Session extends Emitter {
  /**
   * @param {object} options session options. Options can also include <code>player</code>, <code>decoder</code>, <code>recorder</code> and <code>encoder</code> overrides.
   * <code>options.channels</code> is the list of channel names to connect to. When it is omitted, the session connects to <code>options.channel</code> only and stores that name as a one-item list.
   * When both are omitted, the session connects to every channel in the user's contact list, and <code>options.channels</code> holds the server's list from each logon (see <code>channelsTruncated</code>). A listen-only session must name its channels.
   * <code>options.channel</code> is the default channel for outgoing messages. It must be a channel name, and one of <code>options.channels</code> when both are set. When <code>options.channels</code> is set and <code>options.channel</code> is omitted, there is no default until the caller sets one.
   * <code>options.excludeChannels</code> lists contact list channels such a session leaves out, the ones the user turned off with <code>disconnectChannel</code>; the session keeps the list in <code>excludedChannels</code> for the app to store.
   * <code>options.muteIncomingAudio</code> keeps incoming voice messages silent while still raising their events, for a session that only sends.
   * @return {ZCC.Session} <code>ZCC.Session</code> instance
   **/
  constructor(options) {
    super();
    const library = Utils.getLoadedLibrary();
    Session.validateInitialOptions(options);
    this.options = Object.assign({}, library.Sdk.initOptions, {
      maxConnectAttempts: 5,
      connectRetryTimeoutMs: 1000,
      connectTimeoutMs: 60000,
      autoSendAudio: true,
      noPersistentPlayer: false,
      muteIncomingAudio: false
    }, options);
    // Without channel or channels the server picks the channels at each logon.
    this.joinContactListChannels = options.channel === undefined && options.channels === undefined;
    this.channelsTruncated = false;
    this.logonChannelsPending = false;
    // The contact list channels the user turned off, sent with each logon so a
    // reconnect does not join them again.
    this.excludedChannels = Array.isArray(options.excludeChannels)
      ? options.excludeChannels.filter(isChannelName)
      : [];
    Object.assign(this.options, Session.prepareChannels(this.options));
    this.callbacks = {};
    this.wsConnection = null;
    this.refreshToken = null;
    this.seq = 0;
    this.version = this.options.version || VERSION;
    this.maxConnectAttempts = this.options.maxConnectAttempts;
    this.connectAttempts = this.maxConnectAttempts;
    this.connectRetryTimeoutMs = this.options.connectRetryTimeoutMs;
    this.connectTimeoutMs = this.options.connectTimeoutMs;
    const intervalMs = this.options.clientPing?.intervalMs;
    this.heartbeatIntervalMs =
      intervalMs === undefined
        ? DEFAULT_HEARTBEAT_INTERVAL_MS
        : (typeof intervalMs === 'number' && Number.isFinite(intervalMs))
          ? Math.max(MIN_HEARTBEAT_INTERVAL_MS, intervalMs)
          : DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatConsecutiveMissedAcksThreshold = this.options.clientPing?.consecutiveMissedPongsThreshold;
    this.heartbeatEnabled = !!this.heartbeatIntervalMs && !!this.heartbeatConsecutiveMissedAcksThreshold;
    this.selfDisconnect = false;
    // Set by disconnect() until the next connect(): a reconnect attempt that
    // fails in between must not arm another.
    this.disconnectRequested = false;
    this.incomingMessages = {};
    this.activeOutgoingMessage = null;
    this.activeOutgoingImage = null;
    this.wasOnline = false;
    this.reconnectTimeout = null;
    this.connectTimeout = null;
    this.channelConfigurationErrors = new Set();
    // The last on_channel_status per channel, and one promise shared by
    // every caller waiting for all joined channels to report.
    this.channelStatuses = {};
    this.channelsReadyDeferred = null;
    this.heartbeatTimer = null;
    this.heartbeatAwaitingServerAck = false;
    this.heartbeatMissedAck = 0;
    this.heartbeatFailureTriggered = false;

    if (this.options.enableLogging) {
      this.log = Utils.enableLogging();
    } else {
      this.log = () => {};
    }
  }

  getSeq() {
    return ++this.seq;
  }

  get channelConfigurationError() {
    return this.options.channels.length > 0 && this.channelConfigurationErrors.size === this.options.channels.length;
  }

  /**
   * The last status the server reported for a channel, or <code>undefined</code> before the first one.
   *
   * @param {String} channel channel name
   * @return {Object} the <code>on_channel_status</code> payload (<code>status</code>, <code>users_online</code>, ...)
   */
  getChannelStatus(channel) {
    return this.channelStatuses[channel];
  }

  /**
   * Whether every channel the session joined has reported a status since logon.
   * A stream opened before a channel is ready is refused by the server.
   *
   * @return {Boolean}
   */
  get channelsReady() {
    if (this.logonChannelsPending) {
      return false;
    }
    return this.options.channels.every((channel) => this.channelStatuses[channel] !== undefined);
  }

  /**
   * Resolves once every joined channel has reported a status, or after <code>timeoutMs</code>,
   * or when the session disconnects. Resolves with <code>channelsReady</code>.
   *
   * @param {Number} [timeoutMs] how long to wait at most; waits indefinitely when omitted
   * @return {Promise<Boolean>}
   * @example
session.connect()
  .then(() => session.whenChannelsReady(4000))
  .then((ready) => session.startVoiceMessage());
   */
  whenChannelsReady(timeoutMs) {
    if (this.channelsReady) {
      return Promise.resolve(true);
    }
    if (!this.channelsReadyDeferred) {
      this.channelsReadyDeferred = Promise.defer();
    }
    const ready = this.channelsReadyDeferred.promise;
    if (timeoutMs === undefined) {
      return ready;
    }
    const timeout = Promise.defer();
    const timer = setTimeout(() => timeout.resolve(this.channelsReady), timeoutMs);
    return Promise.race([ready, timeout.promise]).finally(() => clearTimeout(timer));
  }

  // Wakes every caller of whenChannelsReady with the current readiness.
  settleChannelsReady() {
    if (this.channelsReadyDeferred) {
      this.channelsReadyDeferred.resolve(this.channelsReady);
      this.channelsReadyDeferred = null;
    }
  }

  // A fresh logon joins the channels again, so earlier statuses no longer
  // describe them.
  resetChannelsReady() {
    this.channelStatuses = {};
    this.settleChannelsReady();
  }

  static prepareChannels(options) {
    if (options.channel !== undefined && !isChannelName(options.channel)) {
      throw new Error(Constants.ERROR_NOT_ENOUGH_PARAMS);
    }
    const channel = options.channel;
    const channels = options.channels;
    if (channels === undefined && channel === undefined) {
      // The server joins the user's contact list channels; a listen-only session has none.
      if (options.listenOnly) {
        throw new Error(Constants.ERROR_NOT_ENOUGH_PARAMS);
      }
      return {channel: undefined, channels: []};
    }
    if (channels === undefined) {
      if (!channel) {
        throw new Error(Constants.ERROR_NOT_ENOUGH_PARAMS);
      }
      return {channel: channel, channels: [channel]};
    }
    if (!Array.isArray(channels) || channels.length === 0 || !channels.every(isChannelName)) {
      throw new Error(Constants.ERROR_NOT_ENOUGH_PARAMS);
    }
    if (channel && channels.indexOf(channel) === -1) {
      throw new Error(Constants.ERROR_CHANNEL_NOT_IN_LIST);
    }
    return {channel: channel, channels: channels.slice()};
  }

  static validateInitialOptions(initialOptions) {
    if (
      !initialOptions ||
      !initialOptions.serverUrl ||
      (initialOptions.username && !initialOptions.password && !initialOptions.authToken) ||
      (!initialOptions.authToken && !initialOptions.username)
    ) {
      throw new Error(Constants.ERROR_NOT_ENOUGH_PARAMS);
    }
    Session.prepareChannels(initialOptions);
    if (!initialOptions.serverUrl.match(/^wss?:\/\//i)) {
      throw new Error(Constants.ERROR_INVALID_SERVER_PROTOCOL);
    }
  }

  resolveChannel(explicitChannel) {
    if (isChannelName(explicitChannel)) {
      return explicitChannel;
    }
    if (isChannelName(this.options.channel)) {
      return this.options.channel;
    }
    throw new Error(Constants.ERROR_NOT_ENOUGH_PARAMS);
  }

  /**
   * The recipient of a message: <code>{username}</code> for a 1:1 message, else <code>{channel}</code>
   * resolved like <code>resolveChannel</code>.
   *
   * @param {object} options message options; <code>username</code> cannot be combined with
   * <code>channel</code> or <code>channels</code>
   * @return {object} <code>{username}</code> or <code>{channel}</code>
   */
  resolveTarget(options = {}) {
    if (options.username === undefined) {
      return {channel: this.resolveChannel(options.channel)};
    }
    if (typeof options.username !== 'string' || !options.username) {
      throw new Error(Constants.ERROR_NOT_ENOUGH_PARAMS);
    }
    if (options.channel !== undefined || options.channels !== undefined) {
      throw new Error(Constants.ERROR_USERNAME_WITH_CHANNEL);
    }
    return {username: options.username};
  }

  sendMessageCommand(command, options, userCallback) {
    let target;
    try {
      target = this.resolveTarget(options);
    } catch (err) {
      if (typeof userCallback === 'function') {
        userCallback.apply(this, [err]);
      }
      return Promise.reject(err);
    }
    return this.sendCommandWithCallback(command, Object.assign({}, options, target), userCallback);
  }

  sendChannelCommand(command, options, userCallback) {
    let channel;
    try {
      channel = this.resolveChannel(options && options.channel);
    } catch (err) {
      if (typeof userCallback === 'function') {
        userCallback.apply(this, [err]);
      }
      return Promise.reject(err);
    }
    const params = Object.assign({}, options, {channel: channel});
    return this.sendCommandWithCallback(command, params, userCallback);
  }

  /**
   * Connects to zello server and starts new session
   *
   * @param {function} [userCallback] callback for connection event
   * @return {promise} promise that resolves once session successfully started and rejects on sessions start error
   * @example
// promise
session.connect()
  .then(function(result) {
    console.log('Session started: ', result)
  })
  .catch(function(err) {
    console.trace(err);
  });

 // callback
session.connect(function(err, result) {
  if (err) {
    console.trace(err);
    return;
  }
  console.log('session started:', result)
});
   ***/
  connect(userCallback = null) {
    this.disconnectRequested = false;
    return this.connectOrReconnect(userCallback);
  }

  clearExistingReconnectTimeout() {
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
  }

  clearConnectTimeout() {
    if (this.connectTimeout) {
      clearTimeout(this.connectTimeout);
      this.connectTimeout = null;
    }
  }

  connectOrReconnect(userCallback = null, isReconnect = false) {
    this.log(`Connecting to server: ${this.options.serverUrl}, isReconnect: ${isReconnect}`);

    let dfd = Promise.defer();
    if (!this.connectAttempts) {
      this.emit(
        this.channelConfigurationError ? Constants.EVENT_SESSION_DISCONNECT : Constants.EVENT_SESSION_FAIL_CONNECT
      );
      const error = 'Failed to connect';
      if (typeof userCallback === 'function') {
        userCallback.apply(this, [error]);
      }
      dfd.reject(error);
      return dfd.promise;
    }
    if (this.connectAttempts === this.maxConnectAttempts) {
      /**
       * The Session has opened a websocket connection to the server and ready to sign in
       * @event Session#session_start_connect
       */
      this.emit(Constants.EVENT_SESSION_START_CONNECT);
    }
    this.connectAttempts--;
    this.doConnect()
      .then(() => {
        return this.doLogon();
      })
      .then((result) => {
        if (typeof userCallback === 'function') {
          userCallback.apply(this, [null, result]);
        }
        /**
         * The Session has connected and signed in successfully
         * @event Session#session_connect
         */
        this.emit(Constants.EVENT_SESSION_CONNECT);
        this.startHeartbeat();
        dfd.resolve(result);
      })
      .catch((err) => {
        const leaving = this.disconnectRequested;
        this.disconnect(); // this prevents reconnect on ws.close event
        if (this.connectAttempts && !leaving) {
          this.clearExistingReconnectTimeout();
          this.reconnectTimeout = setTimeout(() => {
            this.connectOrReconnect(userCallback, isReconnect);
          }, this.connectRetryTimeoutMs);
          return;
        }
        if (typeof userCallback === 'function') {
          userCallback.apply(this, [err]);
        }
        /**
         * The Session has failed to connect or sign in.
         * @event Session#session_fail_connect
         * @param {string} error Error description
         */
        /**
         * The Session was disconnected and failed to reconnect
         * @event Session#session_disconnect
         * @param {string} error Error description
         */
        this.emit(isReconnect ? Constants.EVENT_SESSION_DISCONNECT : Constants.EVENT_SESSION_FAIL_CONNECT, err);
        dfd.reject(err);
      });
    return dfd.promise;
  }

  doConnect() {
    let dfd = Promise.defer();
    
    // Clear any existing connection timeout before creating a new connection
    this.clearConnectTimeout();
    
    this.wsConnection = new WebSocket(this.options.serverUrl);
    this.wsConnection.binaryType = 'arraybuffer';

    this.connectTimeout = setTimeout(() => {
      if (this.wsConnection && this.wsConnection.readyState !== WebSocket.OPEN) {
        const timeoutError = `WebSocket connection timeout after ${this.connectTimeoutMs}ms`;
        this.connectTimeout = null;
        dfd.reject(timeoutError);
      }
    }, this.connectTimeoutMs);

    this.wsConnection.addEventListener('open', () => {
      this.clearConnectTimeout();
      return dfd.resolve();
    });

    this.wsConnection.addEventListener('message', (event) => {
      this.wsMessageHandler(event.data);
    });

    this.wsConnection.addEventListener('error', (event) => {
      this.clearConnectTimeout();
      return dfd.reject('WebSocket error: ' + event);
    });

    this.wsConnection.addEventListener('close', (closeEvent) => {
      this.clearConnectTimeout();
      this.stopHeartbeat();
      if (this.selfDisconnect) {
        this.selfDisconnect = false;
        return;
      }
      // disconnected from server after initial successful connection
      if (dfd.promise.inspect().state === 'fulfilled') {
        /**
         * The Session was disconnected and will try to reconnect
         * @event Session#session_connection_lost
         * @param {string} error Error description
         */
        this.emit(Constants.EVENT_SESSION_CONNECTION_LOST, closeEvent.reason);
        this.clearExistingReconnectTimeout();
        this.reconnectTimeout = setTimeout(() => {
          this.connectOrReconnect(null, true);
        }, this.connectRetryTimeoutMs);
      }
    });
    return dfd.promise;
  }

  startHeartbeat() {
    if (!this.heartbeatEnabled) {
      return;
    }

    this.stopHeartbeat();
    this.heartbeatFailureTriggered = false;
    this.scheduleHeartbeatTick();
  }

  scheduleHeartbeatTick() {
    if (!this.heartbeatEnabled || this.heartbeatFailureTriggered) {
      return;
    }

    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = null;
      this.heartbeatTick();
    }, this.heartbeatIntervalMs);
  }

  heartbeatTick() {
    if (!this.wsConnection || this.wsConnection.readyState !== WebSocket.OPEN) {
      return this.scheduleHeartbeatTick();
    }

    if (this.heartbeatAwaitingServerAck) {
      this.heartbeatMissedAck += 1;
    } else {
      this.heartbeatAwaitingServerAck = true;
      this.sendCommandWithCallback('keepalive', {})
    }

    if (this.heartbeatMissedAck >= this.heartbeatConsecutiveMissedAcksThreshold) {
      this.heartbeatFailureTriggered = true;

      this.emit(Constants.EVENT_SESSION_CONNECTION_LOST, 'heartbeat timeout');
      return; // do NOT reschedule
    }

    this.scheduleHeartbeatTick();
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.heartbeatFailureTriggered = false;
    this.heartbeatAwaitingServerAck = false;
    this.heartbeatMissedAck = 0;
  }

  handleKeepaliveAck() {
    if (!this.heartbeatEnabled || this.heartbeatFailureTriggered) {
      return;
    }
    this.heartbeatAwaitingServerAck = false;
    this.heartbeatMissedAck = 0;
  }

  doLogon(refreshToken = '') {
    this.resetChannelsReady();
    let dfd = Promise.defer();
    let params = {
      'command': 'logon',
      'seq': this.getSeq()
    };
    if (this.joinContactListChannels) {
      this.logonChannelsPending = true;
      if (this.excludedChannels.length > 0) {
        params.exclude_channels = this.excludedChannels.slice();
      }
    } else {
      params.channels = this.options.channels.slice();
    }

    if (refreshToken) {
      params.refresh_token = refreshToken;
    } else {
      params.auth_token = this.options.authToken;
      params.token_version = this.options.tokenVersion;
    }

    if (this.options.listenOnly) {
      params.listen_only = true;
    }

    if (this.options.username) {
      params.username = this.options.username;
      params.password = this.options.password;
    }

    params.version = this.version;
    if (this.options.platformName) {
      params.platform_name = this.options.platformName;
    }
    if (this.options.platformType) {
      params.platform_type = this.options.platformType;
    }
    if (this.options.language) {
      params.language = this.options.language;
    }

    if (this.options.features) {
      params.features = this.options.features;
    }

    this.log(`Logging in as ${this.options.username}`);

    let callback = (err, data) => {
      if (this.joinContactListChannels) {
        this.logonChannelsPending = false;
        if (!err && Array.isArray(data.channels)) {
          this.options.channels = data.channels.slice();
          this.channelsTruncated = !!data.channels_truncated;
        }
        if (this.channelsReady) {
          this.settleChannelsReady();
        }
      }
      if (err) {
        dfd.reject(err);
        return;
      }
      dfd.resolve(data);
    };
    this.sendCommand(params, callback);
    return dfd.promise;
  }

  /**
   * Closes session and disconnects from zello server. To start session again you need to call <code>session.connect</code>
   */
  disconnect() {
    this.disconnectRequested = true;
    // A reconnect armed by a dropped socket would otherwise outlive this
    // call and open a socket nobody asked for.
    this.clearExistingReconnectTimeout();
    this.clearConnectTimeout();
    this.stopHeartbeat();
    if (this.wsConnection && this.wsConnection.readyState !== WebSocket.CLOSED) {
      // Only a socket not yet closed will fire the close event that
      // selfDisconnect tells apart from a drop; a closed one already did.
      this.selfDisconnect = true;
      this.wsConnection.close();
    }
    this.settleChannelsReady();
  }

  wsBinaryDataHandler(data) {
    let parsedData = Utils.parseIncomingBinaryMessage(data);
    switch (parsedData.messageType) {
      case Constants.MESSAGE_TYPE_AUDIO:
        /**
         * The Session is receiving incoming voice message packet (with encoded audio)
         * @event Session#incoming_voice_data
         * @param {Object} incomingVoicePacket voice message packet object
         * @property {Uint8Array} messageData encoded (opus) data
         * @property {Number} messageId incoming message id
         * @property {Number} packetId incoming packet id
         */
        this.emitTo(Constants.EVENT_INCOMING_VOICE_DATA, parsedData.messageId, parsedData);
        break;
      case Constants.MESSAGE_TYPE_IMAGE:
        this.emitTo(Constants.EVENT_INCOMING_IMAGE_DATA, parsedData.messageId, parsedData);
        break;

    }
  }

  jsonDataHandler(jsonData) {
    if (jsonData && jsonData.seq) {
      this.handleCallbacks(jsonData);
    }
    if (jsonData.refresh_token) {
      this.refreshToken = jsonData.refresh_token;
    }
    const library = Utils.getLoadedLibrary();
    switch (jsonData.command) {
      case 'on_error':
        let error = Constants.ERROR_TYPE_UNKNOWN_SERVER_ERROR;
        if (jsonData.error) {
          error = jsonData.error;
        }
        /**
         * The Session received error message from server
         * @event Session#error
         * @param {string} error Error description
         */
        this.emit(Constants.EVENT_ERROR, error);
        break;
      case 'on_channel_status':
        /**
         * The Session is receiving channel status update
         * @event Session#status
         * @param {JSON} status JSON object
         * @property {String} channel channel name
         * @property {String} status new channel status
         * @property {Number} users_online number of online users
         */
        if (!this.wasOnline) {
          switch (jsonData.status) {
            case Constants.SN_STATUS_ONLINE:
              this.wasOnline = true;
              this.connectAttempts = this.maxConnectAttempts;
              break;
            case Constants.SN_STATUS_OFFLINE:
              if (jsonData.error && jsonData.error_type === Constants.ERROR_TYPE_CONFIGURATION) {
                if (this.options.channels.indexOf(jsonData.channel) !== -1) {
                  this.channelConfigurationErrors.add(jsonData.channel);
                }
              }
              break;
          }
        }
        if (typeof jsonData.channel === 'string') {
          this.channelStatuses[jsonData.channel] = jsonData;
          if (this.channelsReady) {
            this.settleChannelsReady();
          }
        }
        this.emit(Constants.EVENT_STATUS, jsonData);
        break;
      case 'on_stream_start':
        const incomingMessage = new library.IncomingMessage(jsonData, this);
        this.incomingMessages[jsonData.stream_id] = incomingMessage;
        incomingMessage.init().then(() => {
          if (this.options.muteIncomingAudio) {
            incomingMessage.mute(true);
          }
          /**
           * Incoming voice message is about to start.
           * @event Session#incoming_voice_will_start
           * @param {ZCC.IncomingMessage} incomingMessage message instance
           */
          this.emit(
            Constants.EVENT_INCOMING_VOICE_WILL_START,
            incomingMessage
          );
        }).catch((err) => {
          /**
           * Failed to start an incoming voice message.
           * @event Session#incoming_voice_fail_start
           * @param {ZCC.IncomingMessage} incomingMessage message instance
           * @param {String} err error description
           */
          this.emit(Constants.EVENT_INCOMING_VOICE_FAIL_START, incomingMessage, err);
        });

        break;
      case 'on_stream_stop':
        /**
         * Outgoing voice message stopped by the server
         * @event Session#outgoing_voice_did_stop
         * @param {number} streamId unique identifier of the stream which has been stopped
         * @param {string} [channel] the channel the stream was on, when it belongs to the active outgoing message
         */
        if (!this.incomingMessages[jsonData.stream_id]) {
          const endedChannel = this.activeOutgoingMessage
            ? this.activeOutgoingMessage.streamEnded(jsonData.stream_id)
            : undefined;
          this.emit(Constants.EVENT_OUTGOING_VOICE_DID_STOP, jsonData.stream_id, endedChannel);
          break;
        }
        /**
         * Incoming voice message stopped
         * @event Session#incoming_voice_did_stop
         * @param {ZCC.IncomingMessage} incomingMessage incoming message instance
         */
        this.emitTo(Constants.EVENT_INCOMING_VOICE_DID_STOP, jsonData.stream_id, this.incomingMessages[jsonData.stream_id]);
        break;
      case 'on_text_message':
        /**
         * Incoming channel text message
         * @event Session#incoming_text_message
         * @param json textMessage textMessage JSON
         */
        this.emit(Constants.EVENT_INCOMING_TEXT_MESSAGE, jsonData);
        break;
      case 'on_location':
        /**
         * Incoming location coordinates
         * @event Session#incoming_location
         * @param json location location data JSON
         */
        this.emit(Constants.EVENT_INCOMING_LOCATION, jsonData);
        break;
      case 'on_image':
        /**
         * Incoming image JSON metadata
         * @event Session#incoming_image
         * @param {ZCC.IncomingImage} IncomingImage incoming image instance
         */
        const incomingImage = new library.IncomingImage(jsonData, this);
        this.emit(Constants.EVENT_INCOMING_IMAGE, incomingImage);
        break;
      case 'on_transcription':
        this.emit(Constants.EVENT_TRANSCRIPTION, jsonData);
        break;
      case 'on_user_profiles':
        /**
         * Profiles of users the session has encountered (message authors,
         * channel members, contacts), one batch at a time. Delivered only
         * when the session was created with
         * <code>features: { profiles: true }</code>. A user without a profile
         * gets no entry; an entry without picture fields and without
         * <code>profile_ts</code> retracts a profile sent earlier.
         * @event Session#user_profiles
         * @param {Array<Object>} profiles user profile JSON objects, each with:
         * @property {string} username user name the profile belongs to.
         * @property {string} display_name name to show for the user.
         * @property {string} [profile_picture] profile picture URL.
         * @property {string} [profile_picture_thumb] profile picture thumbnail URL.
         * @property {number} [profile_ts] profile timestamp, absent when the user has no profile.
         */
        this.emit(Constants.EVENT_USER_PROFILES, jsonData.profiles || []);
        break;
      case 'on_dispatch_call_status':
        /**
         * Incoming dispatch call status change information
         * @event Session#dispatch_call_status
         * @param json dispatch call status JSON object
         * @property {string} channel channel name.
         * @property {string} status updated status of the call - one of 'taken', 'received', 'ended'.
         * @property {number} call_id dispatch call unique identifier.
         * @property {string} dispatcher user name of the dispatcher who has taken the call.
         * @property {string} dispatcher_display_name display name of the dispatcher who has taken the call.
         * @property {string} dispatcher_profile_picture profile picture URL of the dispatcher who has taken the call.
         */
        this.emit(Constants.EVENT_DISPATCH_CALL_STATUS, jsonData);
        break;
    }
  }

  wsMessageHandler(data) {
    this.handleKeepaliveAck();
    let jsonData = null;
    try {
      jsonData = JSON.parse(data);
    } catch (e) { }

    if (!jsonData) {
      return this.wsBinaryDataHandler(data);
    }
    return this.jsonDataHandler(jsonData);
  }

  handleCallbacks(jsonData) {
    let error = jsonData.error ? jsonData.error : null;
    let callback = this.callbacks[jsonData.seq];
    if (typeof  callback !== 'function') {
      return;
    }
    callback.apply(this, [error, jsonData]);
    delete this.callbacks[jsonData.seq];
  }

  // Only an open socket takes data. Sending on one still connecting throws,
  // and a frame the encoder flushes after a drop reaches here from the
  // worker's message handler, where nothing catches it; a command dropped
  // here is answered no more than one sent on a closed socket.
  sendCommand(params, callback = null) {
    if (!isOpen(this.wsConnection)) {
      this.log(`Not connected, dropping command: ${params.command}`);
      return;
    }
    if (params.seq && callback) {
      this.callbacks[params.seq] = callback;
    }
    this.wsConnection.send(JSON.stringify(params));
  }

  sendBinary(data) {
    if (!isOpen(this.wsConnection)) {
      return;
    }
    this.wsConnection.send(data);
  }

  /**
   * Starts a media stream
   *
   * @param {object} options Options for starting the stream
   *
   * @property {String} [options.for] Optional username to send the stream to
   * @property {String} [options.username] Optional username to send a 1:1 stream to, in place of a channel
   *
   * @param {function} [userCallback] Callback fired when the stream is started or fails to start
   *
   * @return {Promise} Promise that resolves once the stream is successfully started and rejects on failure
   *
   * @example
   * session.startStream({
   *   for: 'username',
   * });
   */
  startStream(options = {}, userCallback = null) {
    return this.sendMessageCommand('start_stream', options, userCallback);
  }

  stopStream(options = {}, userCallback = null) {
    return this.sendMessageCommand('stop_stream', options, userCallback);
  }

  /**
   * Starts a voice message by creating OutgoingMessage instance
   *
   * @param {object} options options for outgoing messages.
   * Options can also include <code>recorder</code> and <code>encoder</code> overrides.
   * @param {function} [userCallback] callback called once the voice message has been started or failed to start.
   *
   * @return {ZCC.OutgoingMessage} OutgoingMessage object
   * @example
   *
// use default recorder and encoder
var outgoingMessage = session.startVoiceMessage();

// send a 1:1 message to a contact instead of a channel
var outgoingMessage = session.startVoiceMessage({
  username: 'watson'
});

// send one message to several channels the session joined; each channel
// reports through the message's stream_started / stream_failed events
var outgoingMessage = session.startVoiceMessage({
  channels: ['Baker Street 221B', 'Reichenbach Falls']
});

// send audio already in memory (a recorded announcement) at real-time pace;
// the message stops itself after the last sample
var outgoingMessage = session.startVoiceMessage({
  channels: ['Baker Street 221B', 'Reichenbach Falls'],
  recorder: new ZCC.ReplayRecorder(recordedPcm, 48000)
});

// use custom recorder
var outgoingMessage = session.startVoiceMessage({
  recorder: CustomRecorder
});

// use custom recorder and encoder
var outgoingMessage = session.startVoiceMessage({
  recorder: CustomRecorder,
  encoder: CustomEncoder
});

// reply to a dispatch call the session holds, or broadcast to every channel user
var outgoingMessage = session.startVoiceMessage({
  callId: 1758300000123
});
var outgoingMessage = session.startVoiceMessage({
  broadcast: true
});

// specify custom talk priority
// standard values are talkPriorityNormal and talkPriorityLow
var outgoingMessage = session.startVoiceMessage({
  talkPriority: ZCC.OutgoingMessage.talkPriorityNormal
});

// play a ready-to-send sound once the server accepts the stream; recording
// starts when the returned promise settles, so the sound is not recorded
var outgoingMessage = session.startVoiceMessage({
  beforeRecording: function(result) {
    var sound = new Audio('ready-to-send.wav');
    return new Promise(function(resolve) {
      sound.onended = resolve;
      sound.play().catch(resolve);
    });
  }
});
 **/
  startVoiceMessage(options = {}, userCallback = null) {
    const library = Utils.getLoadedLibrary();
    this.activeOutgoingMessage = new library.OutgoingMessage(this, options, userCallback);

    this.activeOutgoingMessage.on(Constants.EVENT_DATA_ENCODED, (data) => {
      if (!this.activeOutgoingMessage.options.autoSendAudio) {
        return;
      }
      this.sendBinary(data);
    });

    return this.activeOutgoingMessage;
  }

  onIncomingVoiceDidStart(incomingMessage) {
    /**
     * Incoming voice message did start (first packet received)
     *
     * @event Session#incoming_voice_did_start
     * @param {ZCC.IncomingMessage} incoming message instance
     */
    this.emit(Constants.EVENT_INCOMING_VOICE_DID_START, incomingMessage);
  }

  onIncomingVoiceDecoded(pcmData, incomingMessage) {
    /**
     * Incoming voice message packet decoded
     * @event Session#incoming_voice_data_decoded
     * @param {Float32Array} pcmData decoded pcm packet
     * @param {ZCC.IncomingMessage} incoming message instance
     */
    this.emit(Constants.EVENT_INCOMING_VOICE_DATA_DECODED, pcmData, incomingMessage);
  }

  onIncomingVoicePlaybackStopped(incomingMessage) {
    this.emit(Constants.EVENT_INCOMING_VOICE_DID_STOP_PLAYBACK, incomingMessage);
  }

  /**
   * Starts sending an image message by creating OutgoingImage instance
   *
   * @param {object} options options for outgoing image.
   * @property {String} for optional username to send this image to
   * @property {String} username optional username to send a 1:1 image to, in place of a channel
   * @property {Boolean} preview set it to false to automatically send an image without previewing.
   *                              if set to true (default) you will need to call OutgoingImage.send() to send an image
   * @property {File} File object (optional) if provided this file is send as an image with a source 'library'
   *
   * @param {function} [userErrorCallback] called with an error when the image cannot be sent,
   * including when <code>preview</code> is false and no channel can be resolved, or when the server
   * rejects the image. Those failures happen after the file is read, so they do not throw from
   * <code>sendImage</code>.
   *
   * @return {ZCC.OutgoingImage} OutgoingImage object
   * @example
   *
   var outgoingImage = session.sendImage({
    preview: false,
    for: 'username'
   }, function(err) {
    if (err) {
      console.trace(err);
    }
   });
   **/
  sendImage(options = {}, userErrorCallback = null) {
    const library = Utils.getLoadedLibrary();
    this.activeOutgoingImage = new library.OutgoingImage(this, options, userErrorCallback);
    return this.activeOutgoingImage;
  }

  /**
   * Sends a text message
   *
   * @param {object} options options for outgoing text message.
   * @property {String} options.text message text
   * @property {String} [options.for] optional username to send this text message to
   * @property {String} [options.username] optional username to send a 1:1 text message to, in place of a channel
   *
   * @param {function} [userCallback] callback that is fired on message being send or failed to be sent
   * @return {promise} promise that resolves once session successfully send a text message and rejects if
   *                   text message sending failed
   * @example
   * session.sendTextMessage({
   *   text: 'Hello Zello!',
   *   for: 'username',
   * });
   * session.sendTextMessage({
   *   text: 'Come at once',
   *   username: 'watson',
   * });
   **/
  sendTextMessage(options = {}, userCallback = null) {
    return this.sendMessageCommand('send_text_message', options, userCallback);
  }

  sendLocation(options = {}, userCallback = null) {
    return this.sendMessageCommand('send_location', options, userCallback);
  }

  /**
   * Fetches the contact list of the logged-in user: the users it can reach
   * (with display names and last known presence) and the channels it belongs
   * to. Not available to anonymous or listen-only sessions.
   *
   * @param {function} [userCallback] callback that is fired with the contact list or an error
   * @return {promise} promise that resolves with <code>{ users, channels }</code> and rejects if
   *                   the server refused the request
   * @example
   * session.getContacts().then(({ users, channels }) => {
   *   users.forEach((u) => console.log(u.username, u.display_name, u.status));
   *   channels.forEach((c) => console.log(c.name, c.dispatch, c.team));
   * });
   **/
  getContacts(userCallback = null) {
    return this.sendCommandWithCallback('get_contacts', {}, userCallback);
  }

  /**
   * Fetches the users currently connected to a channel, whether or not they
   * are in the account's contact list. The reply is the online roster, not
   * the channel's full membership. The channel must be one of the session's
   * channels.
   *
   * @param {String} [channel] channel name; defaults to the session's channel option
   * @param {function} [userCallback] callback that is fired with the user list or an error
   * @return {promise} promise that resolves with <code>{ users }</code> and rejects if
   *                   the server refused the request
   * @example
   * session.getChannelUsers().then(({ users }) => {
   *   users.forEach((u) => console.log(u.username, u.display_name, u.dispatcher));
   * });
   **/
  getChannelUsers(channel = null, userCallback = null) {
    const options = {
      channel: channel || this.options.channel
    };
    return this.sendCommandWithCallback('get_channel_users', options, userCallback);
  }

  /**
   * Reads the channel's stored history. Available on Zello Work networks with
   * offline channel messages enabled; <code>status</code> events report it as
   * <code>history_supported</code>. The server keeps the last 24 hours, at most
   * 50 messages per request, and this method returns metadata only: replay a
   * voice entry with <code>playHistoryMessage</code> and fetch an image with
   * <code>getHistoryImage</code>.
   *
   * @param {object} [options] history options
   * @property {Number} [options.since] Unix timestamp in milliseconds of the newest message the client
   *                    already holds; omit or pass 0 for everything the server kept
   * @property {String} [options.channel] channel to read, defaults to the session channel
   * @param {function} [userCallback] callback that is fired with the history or an error
   * @return {promise} promise that resolves with <code>{success, channel, messages}</code>, oldest message
   *                   first, each carrying <code>type</code> (<code>audio</code>, <code>text</code>,
   *                   <code>image</code>, <code>location</code> or <code>alert</code>),
   *                   <code>message_id</code>, <code>from</code>, <code>ts</code> and the type's own
   *                   fields; rejects on error, with <code>'busy'</code> while another history request
   *                   is still in flight and <code>'not supported'</code> where history is unavailable
   * @example
   *
   session.getHistory({ since: 1758300000000 }).then(function(result) {
     result.messages.forEach(function(message) {
       console.log(message.type, message.from, message.ts);
     });
   });
   **/
  getHistory(options = {}, userCallback = null) {
    if (typeof options === 'function') {
      userCallback = options;
      options = {};
    }
    const params = Object.assign({ channel: this.options.channel }, options);
    return this.sendCommandWithCallback('get_history', params, userCallback);
  }

  /**
   * Replays one stored voice message from the channel history. The server
   * downloads the recorded audio and delivers it like any incoming voice
   * message: <code>incoming_voice_will_start</code> fires with a message whose
   * data carries <code>message_id</code>, followed by the audio and
   * <code>incoming_voice_did_stop</code>. The playback gets its own stream id;
   * match it to the history entry through <code>message_id</code>. Cancel it
   * with <code>stopHistoryMessage</code>.
   *
   * @param {Number} messageId the <code>message_id</code> of an <code>audio</code> entry
   *                 returned by <code>getHistory</code>
   * @param {object} [options] playback options
   * @property {Number} [options.since] cursor to re-read the history with when the message is not in the
   *                    most recent <code>getHistory</code> result for the channel
   * @property {String} [options.channel] channel the message belongs to, defaults to the session channel
   * @param {function} [userCallback] callback that is fired on playback starting or an error
   * @return {promise} promise that resolves with <code>{success, message_id, stream_id}</code> once
   *                   playback starts and rejects if it failed. One playback runs at a time; a second
   *                   request while one is running fails with <code>'busy'</code>, an entry that is not
   *                   audio with <code>'message not playable'</code>, one the server no longer holds
   *                   with <code>'no message'</code>, and one stopped before it started with
   *                   <code>'stopped'</code>
   * @example
   *
   session.playHistoryMessage(22695);
   **/
  playHistoryMessage(messageId, options = {}, userCallback = null) {
    if (typeof options === 'function') {
      userCallback = options;
      options = {};
    }
    const params = Object.assign(
      { channel: this.options.channel },
      options,
      { message_id: messageId }
    );
    return this.sendCommandWithCallback('play_history_message', params, userCallback);
  }

  /**
   * Stops the playback started by <code>playHistoryMessage</code>. A playback
   * that already started ends with <code>incoming_voice_did_stop</code>; one still
   * being prepared never starts and its <code>playHistoryMessage</code> rejects
   * with <code>'stopped'</code>.
   *
   * @param {function} [userCallback] callback that is fired on success or an error
   * @return {promise} promise that resolves once the stop is accepted and rejects with
   *                   <code>'not playing'</code> when no playback is in flight
   * @example
   *
   session.stopHistoryMessage();
   **/
  stopHistoryMessage(userCallback = null) {
    return this.sendCommandWithCallback('stop_history_message', {}, userCallback);
  }

  /**
   * Fetches one stored image from the channel history. The server downloads
   * it and delivers it like a live one: <code>incoming_image</code> fires with an
   * <code>IncomingImage</code> whose data carries the <code>message_id</code>, and
   * the thumbnail and full image follow on that instance.
   *
   * @param {Number} messageId the <code>message_id</code> of an <code>image</code> entry
   *                 returned by <code>getHistory</code>
   * @param {object} [options] fetch options
   * @property {Number} [options.since] cursor to re-read the history with when the message is not in the
   *                    most recent <code>getHistory</code> result for the channel
   * @property {String} [options.channel] channel the message belongs to, defaults to the session channel
   * @param {function} [userCallback] callback that is fired once the fetch is accepted or on an error
   * @return {promise} promise that resolves with <code>{success, message_id}</code> just before the
   *                   <code>incoming_image</code> event and rejects if it failed. One fetch runs at a
   *                   time; a second request while one is running fails with <code>'busy'</code>, an
   *                   entry that is not an image with <code>'message not playable'</code>, and one the
   *                   server no longer holds with <code>'no message'</code>
   * @example
   *
   session.on('incoming_image', function(image) {
     image.on('image', function(data) { console.log(image.messageData.message_id, data.length); });
   });
   session.getHistoryImage(22710);
   **/
  getHistoryImage(messageId, options = {}, userCallback = null) {
    if (typeof options === 'function') {
      userCallback = options;
      options = {};
    }
    const params = Object.assign(
      { channel: this.options.channel },
      options,
      { message_id: messageId }
    );
    return this.sendCommandWithCallback('get_history_image', params, userCallback);
  }

  /**
   * Stops an ongoing dispatch call
   *
   * @param {Number} callId the ID of the ongoing dispatch call to be over.
   * @param {String|function} [channelOrCallback] channel to end the call on, or the completion callback.
   * A channel name sends <code>end_dispatch_call</code> to that channel instead of the session default.
   * A function keeps <code>endDispatchCall(callId, callback)</code> working.
   * @param {function} [userCallback] completion callback, used when the second argument is a channel name.
   * @return {promise} promise that resolves once session successfully stopped the dispatch call and rejects if
   *                   stopping the dispatch call is failed.
   * @example
   *
   session.endDispatchCall(123456789);
   session.endDispatchCall(123456789, 'Dispatch');
   **/
  endDispatchCall(callId, channelOrCallback = null, userCallback = null) {
    const {channel, callback} = parseChannelOrCallback(channelOrCallback, userCallback);
    const params = {
      call_id: callId
    };
    if (channel) {
      params.channel = channel;
    }
    return this.sendChannelCommand('end_dispatch_call', params, callback);
  }

  /**
   * Retrieves the dispatch calls visible to this session: for a dispatcher,
   * every pending call plus their own active ones; for a caller, their own.
   *
   * @param {String|function} [channelOrCallback] channel to read the queue of, or the completion
   * callback. A channel name targets that channel instead of the session default.
   * @param {function} [userCallback] completion callback, used when the first argument is a channel name.
   * @return {promise} promise that resolves with <code>{success, calls}</code> where each call is
   *                   <code>{id, user, status, dispatcher, initiator, messages}</code> and each message is
   *                   <code>{message_id, type, author, ts, packet_duration}</code>; rejects on error.
   * @example
   *
   session.getDispatchCalls().then(function(result) {
     console.log(result.calls);
   });
   session.getDispatchCalls('Dispatch').then(function(result) {
     console.log(result.calls);
   });
   **/
  getDispatchCalls(channelOrCallback = null, userCallback = null) {
    const {channel, callback} = parseChannelOrCallback(channelOrCallback, userCallback);
    const params = {};
    if (channel) {
      params.channel = channel;
    }
    return this.sendChannelCommand('get_dispatch_calls', params, callback);
  }

  /**
   * Takes a pending dispatch call, making this session's user its dispatcher.
   *
   * @param {Number} callId the ID of the pending dispatch call to take.
   * @param {String|function} [channelOrCallback] channel the call lives on, or the completion
   * callback. A channel name targets that channel instead of the session default.
   * @param {function} [userCallback] completion callback, used when the second argument is a channel name.
   * @return {promise} promise that resolves with <code>{success, call}</code> once the call is taken
   *                   and rejects if taking it failed. A call another dispatcher already holds
   *                   fails with error <code>'taken'</code>, and the response names them in
   *                   <code>dispatcher</code>.
   * @example
   *
   session.takeDispatchCall(123456789);
   session.takeDispatchCall(123456789, 'Dispatch');
   **/
  takeDispatchCall(callId, channelOrCallback = null, userCallback = null) {
    const {channel, callback} = parseChannelOrCallback(channelOrCallback, userCallback);
    const params = {
      call_id: callId
    };
    if (channel) {
      params.channel = channel;
    }
    return this.sendChannelCommand('take_dispatch_call', params, callback);
  }

  /**
   * Plays back one message from a pending or taken dispatch call. The server
   * downloads the recorded audio and delivers it like any incoming voice
   * message: <code>incoming_voice_will_start</code> fires with a message whose
   * data carries <code>call_id</code> and <code>message_id</code>, followed by
   * the audio and <code>incoming_voice_did_stop</code>.
   *
   * @param {Number} callId the ID of the dispatch call the message belongs to.
   * @param {Number} messageId the ID of the message to play, from the call's
   *                 <code>messages</code> list returned by <code>getDispatchCalls</code>.
   * @param {String|function} [channelOrCallback] channel the call lives on, or the completion
   * callback. A channel name targets that channel instead of the session default.
   * @param {function} [userCallback] completion callback, used when the third argument is a channel name.
   * @return {promise} promise that resolves with <code>{success, stream_id}</code> once playback
   *                   starts and rejects if it failed. One playback runs at a time per session: a
   *                   second request while one is running fails with error <code>'busy'</code>, and
   *                   a playback cancelled by <code>stopDispatchMessage</code> before its audio was
   *                   ready fails with error <code>'stopped'</code>.
   * @example
   *
   session.playDispatchMessage(123456789, 411);
   session.playDispatchMessage(123456789, 411, 'Dispatch');
   **/
  playDispatchMessage(callId, messageId, channelOrCallback = null, userCallback = null) {
    const {channel, callback} = parseChannelOrCallback(channelOrCallback, userCallback);
    const params = {
      call_id: callId,
      message_id: messageId
    };
    if (channel) {
      params.channel = channel;
    }
    return this.sendChannelCommand('play_dispatch_message', params, callback);
  }

  /**
   * Stops the playback started by <code>playDispatchMessage</code>. A playback
   * that already started closes with <code>incoming_voice_did_stop</code>; one
   * still being prepared never starts, and its play rejects with
   * <code>'stopped'</code>.
   *
   * @param {function} [userCallback] callback that is fired on the playback stopping or an error.
   * @return {promise} promise that resolves once the playback is stopped and rejects if there
   *                   is none in flight (error <code>'not playing'</code>).
   * @example
   *
   session.stopDispatchMessage();
   **/
  stopDispatchMessage(userCallback = null) {
    // Playback is per-session, not per-channel, so the command carries no
    // channel and works on a multi-channel session with no default channel.
    return this.sendCommandWithCallback(
      'stop_dispatch_message',
      {},
      userCallback
    );
  }

  /**
   * Connects a channel of the user's contact list, like the power button of the Zello apps.
   * Only a session that joined its contact list channels (one created without
   * <code>options.channel</code> and <code>options.channels</code>) can do this. On success the
   * channel joins <code>options.channels</code> and leaves <code>excludedChannels</code>, and its
   * status arrives as a <code>status</code> event.
   *
   * @param {String} channel name of the contact list channel to connect.
   * @param {function} [userCallback] callback that is fired on the channel connecting or an error.
   * @return {promise} promise that resolves with <code>{success, channel}</code>, the channel name as
   *                   the contact list spells it, and rejects on error: <code>'channel not found'</code>
   *                   for a channel the contact list does not have, <code>'channels limit exceeded'</code>
   *                   when the session holds as many channels as the server allows, and
   *                   <code>'not supported'</code> for a session that named its channels.
   * @example
   *
   session.connectChannel('Night Shift');
   **/
  connectChannel(channel, userCallback = null) {
    return this.sendChannelConnectionCommand('connect_channel', channel, userCallback);
  }

  /**
   * Disconnects a channel of the user's contact list, like the power button of the Zello apps.
   * Only a session that joined its contact list channels can do this. On success the channel
   * leaves <code>options.channels</code>, joins <code>excludedChannels</code> so later logons leave it
   * out, and the session stops receiving it. Channels the network
   * keeps connected (team channels by default) fail with <code>'channel cannot be disconnected'</code>;
   * <code>get_contacts</code> reports them with <code>can_disconnect: false</code>.
   *
   * @param {String} channel name of the contact list channel to disconnect.
   * @param {function} [userCallback] callback that is fired on the channel disconnecting or an error.
   * @return {promise} promise that resolves with <code>{success, channel}</code> and rejects on error.
   * @example
   *
   session.disconnectChannel('Night Shift');
   **/
  disconnectChannel(channel, userCallback = null) {
    return this.sendChannelConnectionCommand('disconnect_channel', channel, userCallback);
  }

  sendChannelConnectionCommand(command, channel, userCallback) {
    return this.sendCommandWithCallback(command, {channel: channel}, (err, data) => {
      if (!err) {
        const name = (data && typeof data.channel === 'string') ? data.channel : channel;
        this.setChannelConnected(name, command === 'connect_channel');
      }
      if (typeof userCallback === 'function') {
        userCallback.apply(this, err ? [err] : [null, data]);
      }
    });
  }

  // setChannelConnected keeps options.channels and excludedChannels in step with
  // connect_channel and disconnect_channel. A disconnected channel forgets its
  // status, so connecting it again waits for a fresh one.
  setChannelConnected(channel, connected) {
    const key = channel.toLowerCase();
    const same = (name) => name.toLowerCase() === key;
    const channels = this.options.channels.filter((name) => !same(name));
    this.excludedChannels = this.excludedChannels.filter((name) => !same(name));
    if (connected) {
      channels.push(channel);
    } else {
      this.excludedChannels.push(channel);
      Object.keys(this.channelStatuses).filter(same).forEach((name) => {
        delete this.channelStatuses[name];
      });
      this.channelConfigurationErrors.forEach((name) => {
        if (same(name)) {
          this.channelConfigurationErrors.delete(name);
        }
      });
    }
    this.options.channels = channels;
    if (this.channelsReady) {
      this.settleChannelsReady();
    }
  }

  sendCommandWithCallback(command, options, userCallback = null) {
    options.seq = this.getSeq();
    options.command = command;
    let dfd = Promise.defer();
    let callback = (err, data) => {
      if (err) {
        if (typeof userCallback === 'function') {
          userCallback.apply(this, [err]);
        }
        dfd.reject(err);
        return;
      }
      if (typeof userCallback === 'function') {
        userCallback.apply(this, [null, data]);
      }
      dfd.resolve(data);
    };
    this.sendCommand(options, callback);
    return dfd.promise;
  }

}

module.exports = Session;
