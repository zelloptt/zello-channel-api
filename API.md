# Zello Channel API specification
[WebSocket](http://www.websocket.org/aboutwebsocket.html) based API to connect to Zello channels

Version 1.0


## Overview

This document is intended for developers interested in implementation of their own Zello Channel API client connecting to Zello channels. If you want to integrate Zello into your iOS or Android app, check out the [Zello SDK](https://sdk.zello.com/) instead.

This API supports a subset of Zello features and is currently focused on sending and receiving channel voice messages. See [Supported features](#supported-features) for the complete list.

To access the API you will need valid account credentials and (for Zello Friends and Family) a valid access token, based on the [JWT](https://jwt.io/) standard. See [Authentication](#authentication).

## API entry points
| Service                 | WebSocket URL
|-------------------------|---
| Zello Friends and Family  | wss://zello.io/ws
| Zello Work              | wss://zellowork.io/ws/`network name`
| Zello Enterprise Server | wss://`your server domain`/ws/mesh

Note that the protocol only supports secure connections over TLS.

## Authentication

The API supports two types of accounts:

Anonymous accounts:

* No need to provide username or password
* Can access unrestricted channels in listen only mode
* Only supported with Zello Friends and Family
* A valid [auth token](AUTH.md) is required for Zello Friends and Family

Named accounts:

* Must include a valid username and password
* Have full access to authorized channels
* Supported for both Zello Work and Zello Friends and Family
* A valid [auth token](AUTH.md) is required for Zello Friends and Family

## Connection keepalive
The API monitors connectivity by sending a [WebSocket Ping frame](https://datatracker.ietf.org/doc/html/rfc6455#section-5.5.2) to the client every 30 seconds. The WebSocket client must respond to the Ping frame with a Pong frame. If a client takes longer than 30 seconds to respond with a Pong frame, the API terminates the connection.

## WebSocket commands protocol

This API uses persistent WebSocket connection with JSON-formatted WebSocket text messages for control protocol and WebSocket binary messages for voice data.

Each control request contains a command and an optional sequence number. 

* `command` Command name
* `seq` Sequence number

A sequence number is required only if a response is expected. Both server and client maintain their own counters to ensure that unique sequence numbers are used with commands that include a sequence number.

## Logon


### `logon`

Authenticates the client and connects to channels. This must be the first command the client sends after establishing WebSocket connection. To stop the session and disconnect from the channels simply close the connection.

Connecting to multiple channels (up to 100) is currently supported for Zello Work only.

A Zello Work user can omit `channels` to connect to every channel in their contact list: the channels and team channels [`get_contacts`](#get_contacts) lists, except channels the user turned off in another Zello app. Channels that can't be turned off are always joined (see [Connecting and disconnecting channels](#connecting-and-disconnecting-channels)). The response lists the channels the session joined. If the user has more channels than the per-session limit, the session joins the first ones and the response sets `channels_truncated`. Each logon resolves the list again, so a reconnect picks up channels added or removed since. An empty `channels` list connects to no channels. Listen-only and anonymous sessions must name their channels.

#### Attributes

| Name            | Type | Value / Description
|-----------------|---|---
| `command`       | string | `logon`
| `seq`           | integer | Command sequence number
| `auth_token`    | string | (Zello Friends and Family only) API authentication token. If omitted `refresh_token` is required. See [Authentication](#authentication).
| `refresh_token` | string | (Zello Friends and Family only) API refresh token. If omitted `auth_token ` is required. See [Authentication](#authentication).
| `username`      | string | (optional for Zello Friends and Family) Username to logon with. If not provided the client will connect anonymously. See [Authentication](#authentication).
| `password`      | string | (optional for Zello Friends and Family) Password to logon with. Required if username is provided.
| `channels`      | array of strings | The list of names of the channels to connect to. (optional for Zello Work users) Omit to connect to every channel in the user's contact list.
| `exclude_channels` | array of strings | (optional; Zello Work only) Contact list channels to leave out when `channels` is omitted, matched ignoring case. Ignored when `channels` is given. Channels that can't be turned off are joined anyway.
| `listen_only`   | boolean | (optional; supported on Zello Friends and Family only) Set to `true` to connect in listen-only mode.
| `version`       | string | (optional) Client version string. If not provided, the server will use the Channel API server version.
| `platform_type` | string | (optional) Client platform type, any string
| `platform_name` | string | (optional) Client platform name, any string. If includes `Gateway` or `Kiosk` (case-insensitive), the Zello Alarms service will track the online status of this client.
| `language`      | string | (optional) Client ISO 639-1 language code. Required for translation channels.
| `features`      | object | (optional) Feature flags object. Include `transcriptions` as a boolean (for example `{"transcriptions": true}`) to enable voice message transcriptions; when enabled, the server emits `on_transcription` events for voice streams. Include `profiles` as a boolean to receive user profiles (display name and picture); when enabled, the server emits [`on_user_profiles`](#on_user_profiles) events as profiles become available. Include `direct_messages` to receive [1:1 messages](#11-messages). Unknown flags are ignored.

### Zello Work

#### Request:
```json
{
  "command": "logon",
  "seq": 1,
  "username": "sherlock",
  "password": "secret",
  "channels": ["Baker Street 221B", "Reichenbach Falls"],
  "features": {
    "transcriptions": true,
    "profiles": true
  }
}
``` 
#### Response:

```json
{
  "seq": 1,
  "success": true,
  "channels": ["Baker Street 221B", "Reichenbach Falls"]
}
```

| Name                 | Type | Value / Description
|----------------------|---|---
| `channels`           | array of strings | The channels the session joined
| `channels_truncated` | boolean | (optional) Present and `true` when `channels` was omitted and the user has more channels than the per-session limit

or

```json
{
  "seq": 1,
  "error": "error code"
}
```
### Zello Friends and Family

#### Request:
```json
{
  "command": "logon",
  "seq": 1,
  "auth_token": "[json web token]",
  "username": "sherlock",
  "password": "secret",
  "channels": ["Baker Street 221B", "Reichenbach Falls"]
}
``` 
#### Response:

```json
{
  "seq": 1,
  "success": true,
  "refresh_token": "[refresh json web token]"
}
```
or

```json
{
  "seq": 1,
  "error": "error code"
}
```

A successful response includes `refresh_token` which can be used to quickly reconnect if the WebSocket connection is broken due to brief network interruption. 
`images_supported` flag indicates channel will accept images. `texting_supported` flag indicates if channel will accept text messages. `locations_supported` flag indicates if channel will accept locations.

#### Response error codes

| Value | Description
|---|---
| `not enough params` | The request is missing required parameters, such as token or username/password
| `not authorized` | The logon fails due to invalid credentials
| `internal server error` | There are any unexpected server side failures; an immediate retry may or may not succeed
| `channels limit exceeded` | The list of channels supplied is longer than supported by the API. 


## Connecting and disconnecting channels

A session that logged on without `channels` can turn the channels of the user's contact list on and off, like the power button in the Zello apps. Connecting a channel joins the session to it, and its status arrives as an [`on_channel_status`](#on_channel_status) event. Disconnecting it stops the session receiving it. The server doesn't remember the change: the next logon joins the contact list channels again. To keep channels off, the client stores the ones it disconnected and sends them as `exclude_channels` with each logon, like the Zello desktop app keeps them in its settings. A session that named its channels gets `not supported` from both commands.

Some channels stay connected. A channel whose network settings set no disconnect or hide the power button can't be turned off, and team channels can't by default. [`get_contacts`](#get_contacts) reports each channel with `connected` and `can_disconnect`.

### `connect_channel`

Connects a channel of the contact list. Connecting a channel that is already connected succeeds without a change.

#### Attributes

| Name | Type | Value / Description
|---|---|---
| `command` | string | `connect_channel`
| `seq` | integer | Command sequence number
| `channel` | string | The channel name, matched against the contact list ignoring case

#### Request:
```json
{
  "command": "connect_channel",
  "seq": 3,
  "channel": "night shift"
}
```

#### Response:

`channel` is the name as the contact list spells it.

```json
{
  "seq": 3,
  "success": true,
  "channel": "Night Shift"
}
```

### `disconnect_channel`

Disconnects a channel of the contact list. Disconnecting a channel that isn't connected succeeds without a change.

#### Attributes

| Name | Type | Value / Description
|---|---|---
| `command` | string | `disconnect_channel`
| `seq` | integer | Command sequence number
| `channel` | string | The channel name, matched against the contact list ignoring case

#### Request:
```json
{
  "command": "disconnect_channel",
  "seq": 4,
  "channel": "Night Shift"
}
```

#### Response:
```json
{
  "seq": 4,
  "success": true,
  "channel": "Night Shift"
}
```

#### Response error codes

| Value | Description
|---|---
| `not supported` | The session named its channels at logon
| `not enough params` | `channel` is missing or empty
| `channel not found` | The contact list has no channel by that name
| `channel cannot be disconnected` | `disconnect_channel` only: the channel stays connected (`can_disconnect` is false)
| `channels limit exceeded` | `connect_channel` only: the session already holds as many channels as the per-session limit
| `channel is busy` | The opposite command for the same channel is still in progress
| `connection timeout` | The server didn't confirm the change in time. The session treats the channel as unchanged; send the command again to settle it


## Streaming voice messages

After successfully connecting to the channel and receiving [channel status](#on_channel_status) you can start sending voice messages. Each message is sent as stream, which begins with `start_stream` command followed by the sequence of binary packets with audio data and ends with `stop_stream` command. Zello uses [Opus](http://opus-codec.org/) voice codec to compress audio stream.

### `start_stream`

Starts a new stream to the channel. The successful response includes `stream_id` which must be used in all data packets for this message as well as in `stop_stream` command.

#### Attributes

| Name | Type | Value / Description
|---|---|---
| `command` | string | `start_stream `
| `seq` | integer | Command sequence number
| `channel` | string | The channel to send the message to
| `type` | string | Stream type. Only `audio` is currently supported
| `codec` | string | The name of audio codec used. Required for `audio` streams. Must be `opus`.
| `codec_header` | string | base64-encoded string, representing audio encoding parameters. Required for `audio` streams. See [below](#codec_header-attribute)
| `packet_duration` | integer | Audio packet duration in milliseconds. Values between 2.5 ms and 60 ms are supported
| `call_id` | integer | Optional, dispatchers only: addresses the stream to a [dispatch call](#dispatch-calls) the sender holds; the audio goes to that call's user alone
| `broadcast` | boolean | Optional, dispatchers only: sends to every channel user despite active calls. Cannot be combined with `call_id`.
| `for` | string | Optional username to send message to. Other users in the channel won't be receiving this message
| `username` | string | Optional, in place of `channel`: the contact to send a [1:1 message](#11-messages) to

##### `codec_header` attribute

`codec_header` is base64-encoded 4 byte array, which represents audio encoding attributes used for the message being sent: 

`{sample_rate_hz(16LE), frames_per_packet(8), frame_size_ms(8)}`

| Byte | Value| Description
|---|---|---
|0 & 1 | `sample_rate_hz` | 16 bit little-endian value of audio sample rate in Hz
|2 | `frames_per_packet` | Number of frames per packet (1 or 2)
|3 | `frame_size_ms` | Audio frame size in milliseconds

Example: value of `gD4BPA==` in base64 decodes to `{0x80, 0x3e, 0x01, 0x3c}` which represents 16000 Hz sample rate, 1 frame per packet, 60 ms frame size. See [example implementation](https://github.com/zelloptt/zello-channel-api/blob/409378acd06257bcd07e3f89e4fbc885a0cc6663/sdks/js/src/classes/utils.js#L60L67). 

#### Request:

```json
{
  "command": "start_stream",
  "seq": 2,
  "channel": "Baker Street 221B",
  "type": "audio",
  "codec": "opus",
  "codec_header": "gD4BPA==",
  "packet_duration": 20
}
``` 

or

```json
{
  "command": "start_stream",
  "seq": 2,
  "channel": "Baker Street 221B",
  "type": "audio",
  "codec": "opus",
  "codec_header": "gD4BPA==",
  "packet_duration": 20,
  "for": "mrs.hudson"
}
```

#### Response:

```json
{
  "seq": 2,
  "success": true,
  "stream_id": 22695
}
```

### `stop_stream`

Stops outgoing stream. Send this command after you sent the last data packet. 

#### Attributes

| Name | Type | Value / Description
|---|---|---
| `command` | string | `stop_stream `
| `seq` | integer | Command sequence number
| `stream_id` | integer | Stream ID as returned in response to `start_stream` command
| `channel` | string | The channel to send the message to


#### Request:

```json
{
  "command": "stop_stream",
  "seq": 3,
  "stream_id": 22695,
  "channel": "Baker Street 221B"
}
```

### Stream data
The same binary packet structure is used for any streamed data (e.g. audio) traveling both ways. The `packet_id` field is populated with the packet number for the audio packets sent from the server to a client. When streaming data to the server the `packet_id` value is ignored and should be filled with zeroes. Fields are stored in network byte order.

`{type(8) = 0x01, stream_id(32), packet_id(32), data[]}`

## Sending images
After successfully connecting to the channel and receiving channel status you can start sending images. 
If channel does not support image messaging you will receive an error for `send_image` command. 
Each image begins with send_image command followed by the sequence of binary packets with image thumbnail data and full image data. 

### `send_image`
Starts sending a new image to the channel. The successful response includes `image_id` which must be used in all data packets for this image.

| Name | Type | Value / Description
|---|---|---
| `command` | string | `send_image `
| `seq` | integer | Command sequence number
| `channel` | string | The channel to send the message to
| `type` | string | Image type. Only `jpeg` is currently supported
| `thumbnail_content_length` | integer | Image thumbnail content length in bytes
| `content_length` | integer | Full image content length in bytes
| `width` | integer | Full image width in pixels
| `height` | integer | Full image width in pixels
| `source` | string | Image source (`camera` or `library`)
| `for` | string | Optional username to send image to. Other users in the channel won't be receiving this image
| `username` | string | Optional, in place of `channel`: the contact to send a [1:1 message](#11-messages) to


#### Request: 
```json
{
  "command": "send_image",
  "seq": 2,
  "channel": "Reichenbach Falls",
  "type": "jpeg",
  "source": "camera",
  "width": 1279,
  "height": 959,
  "thumbnail_content_length": 10616,
  "content_length": 183716
}
```

#### Response:

```json
{
  "seq": 2,
  "success": true,
  "image_id": 22695
}
```

### Sending image binary data
#### Image thumbnail packet
`{type(8) = 0x02, image_id(32), image_type(32) = 0x02, data[]}`

#### Full image packet
`{type(8) = 0x02, image_id(32), image_type(32) = 0x01, data[]}`

## Sending text messages
After successfully connecting to the channel and receiving channel status you can start sending text messages.

### `send_text_message`
Sends a new text message to the channel.

| Name | Type | Value / Description
|---|---|---
| `command` | string | `send_text_message`
| `seq` | integer | Command sequence number
| `channel` | string | The channel to send the message to
| `text` | string | Message text. 30 Kb maximum
| `call_id` | integer | Optional, dispatchers only: addresses the message to a [dispatch call](#dispatch-calls) the sender holds
| `broadcast` | boolean | Optional, dispatchers only: sends to every channel user despite active calls. Cannot be combined with `call_id`
| `for` | string | Optional username to send text message to. Other users in the channel won't be receiving this text message
| `username` | string | Optional, in place of `channel`: the contact to send a [1:1 message](#11-messages) to

#### Request:
```json
{
  "command": "send_text_message",
  "seq": 3,
  "channel": "Reichenbach Falls",
  "text": "Where are you?",
  "for": "holmes"
}
```

#### Response:
```json
{
  "seq": 3,
  "success": true
}
```

## Sending locations
After successfully connecting to the channel and receiving channel status you can start sending locations.

### `send_location`
Sends user's location to the channel.

| Name | Type | Value / Description
|---|---|---
| `command` | string | `send_location`
| `seq` | integer | Command sequence number
| `channel` | string | The channel to send the message to
| `latitude` | number | Shared location latitude
| `longitude` | number | Shared location longitude
| `accuracy` | number | Shared location accuracy in meters
| `formatted_address` | string | Shared location reverse geocoding result (street address)
| `for` | string | Optional username to send location to. Other users in the channel won't be receiving this location data 
| `username` | string | Optional, in place of `channel`: the contact to send a [1:1 message](#11-messages) to

#### Request:
```json
{
  "command": "send_location",
  "seq": 3,
  "channel": "Reichenbach Falls",
  "latitude": 46.714475,
  "longitude": 8.1806319,
  "accuracy": 10,
  "formatted_address": "Hausenstrasse 34, 3860 Meiringen, Switzerland",
  "for": "watson"
}
```

#### Response:
```json
{
  "seq": 3,
  "success": true
}
```

## 1:1 messages
A 1:1 message goes to one contact rather than to a channel, like a conversation with a contact in the Zello apps.

### Sending
`start_stream`, `send_image`, `send_text_message`, and `send_location` take `username` in place of `channel`. A command with both `channel` and `username` goes to the channel.

* The recipient must be in the account's contact list. The server learns where to deliver to from the contact's status, so a contact may be briefly `user is not ready` right after logon.
* The recipient must be online. Messages to an offline contact fail with `user is offline`; offline delivery is not supported yet.
* `for`, `call_id`, and `broadcast` apply to channels only and fail with `invalid request` on a 1:1 message.
* On Zello Work, images follow the network's image setting.

```json
{
  "command": "send_text_message",
  "seq": 4,
  "username": "watson",
  "text": "Come at once if convenient"
}
```

### Receiving
Request 1:1 messages on `logon` with `"features": {"direct_messages": true}`. With the feature, `on_stream_start`, `on_image`, `on_text_message`, and `on_location` also deliver 1:1 messages. These events carry `username`, the other party, and no `channel`. The server tells the sender each message was received, as the Zello apps do.

Without the feature, 1:1 text messages, images, and locations are not delivered, and 1:1 voice keeps the fields it has always had.

```json
{
  "command": "on_text_message",
  "username": "watson",
  "from": "watson",
  "message_id": 16777218,
  "text": "On my way"
}
```

## Dispatch calls

On a channel configured as a dispatch channel, audio from a regular channel user opens a *call*: it enters a queue as `pending`, a dispatcher takes it to make it `active`, and from then on the two talk one-on-one until the call is ended. The commands below let an API client act as the dispatcher; queue changes are delivered to all parties through the [`on_dispatch_call_status`](#on_dispatch_call_status) event. Taking, playing back, and ending calls require the authenticated user to hold the dispatcher role in the channel. Once a call is taken, the dispatcher replies by passing the `call_id` on [`start_stream`](#start_stream) or [`send_text_message`](#send_text_message), which routes the message to that call's user alone.

On a channel that is not a dispatch channel, `get_dispatch_calls`, `take_dispatch_call`, `play_dispatch_message`, and `end_dispatch_call` fail with the error `not a dispatch channel`.

### `get_dispatch_calls`

Retrieves the dispatch calls visible to this session: for a dispatcher, every pending call plus their own active ones; for a regular user, their own calls.

#### Attributes

| Name | Type | Value / Description
|---|---|---
| `command` | string | `get_dispatch_calls`
| `seq` | integer | Command sequence number
| `channel` | string | The dispatch channel name

#### Request:
```json
{
  "command": "get_dispatch_calls",
  "seq": 5,
  "channel": "Dispatch"
}
```

#### Response:
```json
{
  "seq": 5,
  "success": true,
  "calls": [
    {
      "id": 1758300000123,
      "user": "driver42",
      "status": "pending",
      "initiator": "driver42",
      "messages": [
        {
          "message_id": 22695,
          "type": "message",
          "author": "driver42",
          "ts": 1758300000,
          "packet_duration": 20
        }
      ]
    }
  ]
}
```

Each call carries:

| Name | Type | Value / Description
|---|---|---
| `id` | integer | Call id, used by the other dispatch commands
| `user` | string | The channel user the call is with
| `status` | string | `pending` or `active`
| `dispatcher` | string | The dispatcher holding the call. Only present on `active` calls
| `initiator` | string | The user who initiated the call
| `messages` | array of objects | Messages sent while the call sat pending: `message_id`, `type` (`message` for audio), `author`, `ts`, and `packet_duration`. Pass a `message_id` to `play_dispatch_message` to hear it

### `take_dispatch_call`

Takes a pending call, making the authenticated user its dispatcher. Requires the dispatcher role.

#### Attributes

| Name | Type | Value / Description
|---|---|---
| `command` | string | `take_dispatch_call`
| `seq` | integer | Command sequence number
| `channel` | string | The dispatch channel name
| `call_id` | integer | The id of the pending call to take

#### Request:
```json
{
  "command": "take_dispatch_call",
  "seq": 6,
  "channel": "Dispatch",
  "call_id": 1758300000123
}
```

#### Response:
```json
{
  "seq": 6,
  "success": true,
  "call": {
    "id": 1758300000123,
    "user": "driver42",
    "status": "active",
    "dispatcher": "dispatcher1",
    "initiator": "driver42",
    "messages": [ ]
  }
}
```

A call another dispatcher already holds fails with the error `taken`, and the response names them:

```json
{
  "seq": 6,
  "call_id": 1758300000123,
  "dispatcher": "othermary",
  "error": "taken"
}
```

### `play_dispatch_message`

Plays one message from a pending or active call back to this session. The server downloads the recorded audio and delivers it exactly like a live incoming message: an [`on_stream_start`](#on_stream_start) event carrying `call_id` and `message_id`, the binary audio packets, then [`on_stream_stop`](#on_stream_stop). One playback runs at a time per session; a second request while one is running fails with the error `busy`. Cancel a playback with [`stop_dispatch_message`](#stop_dispatch_message); a playback stopped before its audio was ready fails this command with the error `stopped`.

#### Attributes

| Name | Type | Value / Description
|---|---|---
| `command` | string | `play_dispatch_message`
| `seq` | integer | Command sequence number
| `channel` | string | The dispatch channel name
| `call_id` | integer | The id of the call the message belongs to
| `message_id` | integer | The id of the message, from the call's `messages` list

#### Request:
```json
{
  "command": "play_dispatch_message",
  "seq": 7,
  "channel": "Dispatch",
  "call_id": 1758300000123,
  "message_id": 22695
}
```

#### Response:
```json
{
  "seq": 7,
  "success": true,
  "stream_id": 31544
}
```

### `stop_dispatch_message`

Stops the playback started by `play_dispatch_message`. A playback that already delivered its `on_stream_start` closes with its own [`on_stream_stop`](#on_stream_stop); one still being prepared never starts, and its `play_dispatch_message` fails with the error `stopped`. With no playback in flight this command fails with the error `not playing`.

#### Attributes

| Name | Type | Value / Description
|---|---|---
| `command` | string | `stop_dispatch_message`
| `seq` | integer | Command sequence number
| `channel` | string | Optional and ignored: playback is per-connection, so the stop needs no channel

#### Request:
```json
{
  "command": "stop_dispatch_message",
  "seq": 8,
  "channel": "Dispatch"
}
```

#### Response:
```json
{
  "seq": 8,
  "success": true
}
```

### `end_dispatch_call`

Ends an active call.

#### Attributes

| Name | Type | Value / Description
|---|---|---
| `command` | string | `end_dispatch_call`
| `seq` | integer | Command sequence number
| `channel` | string | The dispatch channel name
| `call_id` | integer | The id of the call to end

#### Request:
```json
{
  "command": "end_dispatch_call",
  "seq": 9,
  "channel": "Dispatch",
  "call_id": 1758300000123
}
```

#### Response:
```json
{
  "seq": 9,
  "success": true,
  "call_id": 1758300000123
}
```

## User profiles
Log on with `features` including `"profiles": true` and the server keeps the client informed about the users it encounters: message authors, connected members of a dispatch channel, and contacts whose status the session receives. Each user who has a profile gets an entry in an [`on_user_profiles`](#on_user_profiles) event; a user without one produces no entry, so clients should fall back to the username until a profile arrives. If a profile the client was already sent is removed, the server retracts it with an entry that has no picture fields. Profiles are push-only; there is no command to request one. Profiles fetched together arrive together, so the contact list resolving after `logon` produces a handful of events rather than one per user. The event is sent after the message it relates to, so audio is never delayed by a profile lookup. Profiles are cached per connection and refreshed as they change.

## Channel users

### `get_channel_users`
Returns the users currently connected to a channel the session is logged on to, whether or not they are in the account's contact list. The reply is a snapshot of the online roster, the same population `users_online` counts; it is not the channel's full membership. Call `get_contacts` instead for the account's own contact list. Anonymous listen-only sessions are answered `not supported`.

| Name | Type | Value / Description
|---|---|---
| `command` | string | `get_channel_users`
| `seq` | integer | Command sequence number
| `channel` | string | The channel whose connected users to list. Must be one of the session's channels.

#### Request:
```json
{
  "command": "get_channel_users",
  "seq": 7,
  "channel": "Baker Street"
}
```

#### Response:
```json
{
  "seq": 7,
  "success": true,
  "users": [
    { "username": "sherlock", "display_name": "Sherlock Holmes" },
    { "username": "lestrade", "display_name": "DI Lestrade", "dispatcher": true }
  ]
}
```
or
```json
{
  "seq": 7,
  "error": "channel not found"
}
```
for a channel the session is not connected to.

##### `users` entries

| Name | Type | Value / Description
|---|---|---
| `username` | string | The username
| `display_name` | string | The name to show for the user: the name set in the Zello Work console, then the profile display name, then the username
| `dispatcher` | boolean | (optional) Present and `true` when the user is a dispatcher in this channel

## Contacts

### `get_contacts`
Returns the contact list of the logged-in user as Zello delivers it: every user the account can reach and every channel it belongs to, including team channels. The list is a snapshot; call again after reconnecting or when the network's users or channels change. Anonymous and listen-only sessions have no contact list and receive `not supported`.

| Name | Type | Value / Description
|---|---|---
| `command` | string | `get_contacts`
| `seq` | integer | Command sequence number

#### Request:
```json
{
  "command": "get_contacts",
  "seq": 5
}
```

#### Response:
```json
{
  "seq": 5,
  "success": true,
  "users": [
    {
      "username": "sherlock",
      "display_name": "Sherlock Holmes",
      "full_name": "Sherlock Holmes",
      "job_title": "Consulting detective",
      "status": "online",
      "tags": ["Everyone", "Baker Street"]
    },
    {
      "username": "watson",
      "display_name": "watson",
      "tags": ["Everyone"]
    }
  ],
  "channels": [
    { "name": "Baker Street", "dispatch": false, "team": true },
    { "name": "Dispatch", "dispatch": true, "team": false },
    { "name": "Everyone", "dispatch": false, "team": true }
  ]
}
```

Users are sorted by `display_name`, channels by `name`.

##### `users` entries

| Name | Type | Value / Description
|---|---|---
| `username` | string | The username
| `display_name` | string | The name to show: the name set in the Zello Work console, then the profile display name, then the username
| `full_name` | string | (optional) The name set in the Zello Work console
| `job_title` | string | (optional) The job title set in the Zello Work console
| `status` | string | (optional) Last known presence: `online`, `offline`, `away`, `busy`, `headphones` or `standby`. Absent until the server has received a status update for the user.
| `tags` | array of strings | Names of the team channels the user belongs to

##### `channels` entries

| Name | Type | Value / Description
|---|---|---
| `name` | string | The channel name
| `dispatch` | boolean | Whether the channel is a dispatch channel
| `team` | boolean | Whether the channel is a team channel (derived from user tags) rather than a regular channel

## Channel history

On a Zello Work network with offline channel messages enabled, the server keeps the last 24 hours of a channel's traffic, up to 50 messages per request. Nothing is delivered automatically: an API client asks for it. `get_history` returns the metadata, and the two companion commands bring one message's media back over the socket in the same form a live message would take. Dispatch channels keep no history, and anonymous or kiosk sessions cannot read it. `on_channel_status` reports `history_supported` so a client knows whether to ask.

### `get_history`

Lists the stored messages of a channel newer than a cursor, oldest first.

#### Attributes

| Name | Type | Value / Description
|---|---|---
| `command` | string | `get_history`
| `seq` | integer | Command sequence number
| `channel` | string | The name of the channel
| `since` | integer | (optional) Unix timestamp in milliseconds of the newest message the client already holds. Messages from the next whole second onward are returned. Omit or pass `0` for everything the server kept

#### Request:
```json
{
  "command": "get_history",
  "seq": 9,
  "channel": "Ops",
  "since": 1758300000000
}
```

#### Response:
```json
{
  "seq": 9,
  "success": true,
  "channel": "Ops",
  "messages": [
    {
      "type": "audio",
      "message_id": 22695,
      "from": "alex",
      "ts": 1758300001,
      "packet_duration": 60,
      "playable": true,
      "transcription": "Loading dock is clear"
    },
    {
      "type": "text",
      "message_id": 22701,
      "from": "kim",
      "ts": 1758300042,
      "text": "On my way"
    },
    {
      "type": "image",
      "message_id": 22710,
      "from": "kim",
      "ts": 1758300050,
      "source": "camera",
      "width": 591,
      "height": 1280,
      "content_type": "jpeg",
      "available": true
    }
  ]
}
```

Every message carries `type`, `message_id`, `from`, `ts` (Unix timestamp in seconds) and, when the original was sent with one, `for`. The rest depends on `type`:

| Type | Fields
|---|---
| `audio` | `packet_duration`, `playable` (whether `play_history_message` can replay it), and `transcription` with `language` when the network transcribed it
| `text` | `text`
| `image` | `width`, `height`, `source`, `content_type`, `text` (optional caption), `available` (whether `get_history_image` can fetch it)
| `location` | `latitude`, `longitude`, `formatted_address`, `accuracy`
| `alert` | `text`, `scope` (`all` or `connected`)

The server keeps at most 50 messages per request, newest first, so a busy channel may return fewer than 24 hours of traffic. Only one history command may be in flight on a connection at a time; a second one is answered with `busy`.

### `play_history_message`

Replays one stored voice message to this connection. The message plays exactly like a live incoming stream: [`on_stream_start`](#on_stream_start) with `message_id` set, binary audio packets paced at `packet_duration`, then [`on_stream_stop`](#on_stream_stop). The playback gets its own `stream_id`, distinct from the `message_id` and from any stream live on the connection, so match the stream to the message through the `message_id` on `on_stream_start`.

#### Attributes

| Name | Type | Value / Description
|---|---|---
| `command` | string | `play_history_message`
| `seq` | integer | Command sequence number
| `channel` | string | The name of the channel
| `message_id` | integer | The `message_id` of an `audio` entry returned by `get_history`
| `since` | integer | (optional) Cursor to re-read the history with when the message is not in the most recent `get_history` result for the channel

#### Request:
```json
{
  "command": "play_history_message",
  "seq": 10,
  "channel": "Ops",
  "message_id": 22695
}
```

#### Response:
```json
{
  "seq": 10,
  "success": true,
  "message_id": 22695,
  "stream_id": 31544
}
```

The response is sent when the stream starts. One playback runs at a time per connection; a second request is answered with `busy`. A `message_id` that is not an audio entry is answered with `message not playable`, and one the server no longer holds with `no message`. Cancel a playback with [`stop_history_message`](#stop_history_message); one stopped before its audio was ready fails this command with `stopped`.

### `stop_history_message`

Stops the playback started by `play_history_message`. A playback that already delivered its `on_stream_start` closes with its own [`on_stream_stop`](#on_stream_stop); one still being prepared never starts, and its `play_history_message` fails with `stopped`. With no playback in flight this command fails with `not playing`.

#### Attributes

| Name | Type | Value / Description
|---|---|---
| `command` | string | `stop_history_message`
| `seq` | integer | Command sequence number

#### Request:
```json
{
  "command": "stop_history_message",
  "seq": 12
}
```

#### Response:
```json
{
  "seq": 12,
  "success": true
}
```

### `get_history_image`

Fetches one stored image to this connection, delivered the same way as a live one: [`on_image`](#on_image) followed by the thumbnail and full image [binary packets](#receiving-images-data).

#### Attributes

| Name | Type | Value / Description
|---|---|---
| `command` | string | `get_history_image`
| `seq` | integer | Command sequence number
| `channel` | string | The name of the channel
| `message_id` | integer | The `message_id` of an `image` entry returned by `get_history`
| `since` | integer | (optional) Cursor to re-read the history with when the message is not in the most recent `get_history` result for the channel

#### Request:
```json
{
  "command": "get_history_image",
  "seq": 11,
  "channel": "Ops",
  "message_id": 22710
}
```

#### Response:
```json
{
  "seq": 11,
  "success": true,
  "message_id": 22710
}
```

The response precedes the `on_image` event. One fetch runs at a time per connection; a second request is answered with `busy`. A `message_id` that is not an image entry is answered with `message not playable`, and one the server no longer holds with `no message`.

## Events

### `on_channel_status`

Indicates there was a change in channel status, which may include channel being connected/disconnected, number of online users changed, or supported features changed.

#### Attributes

| Name | Type | Value / Description
|---|---|---
| `command` | string | `on_channel_status`
| `channel ` | string | The name of the channel
| `status ` | string | Channel status. Can be `online` or `offline`
| `users_online ` | integer | Number of users currently connected to the channel.
| `images_supported` | boolean | Channel will accept image messages.
| `texting_supported` | boolean | Channel will accept text messages.
| `locations_supported` | boolean | Channel will accept locations.
| `history_supported` | boolean | Channel history can be read with [`get_history`](#get_history). Zello Work only.
| `error` | string | Includes error description, when channel disconnected due to error. 
| `error_type` | string | `unknown`, `configuration` Indicates error type. When set to `configuration` indicates that current channel configuration doesn't allow connecting using the channel API credentials used.

#### Example:

```json
{
  "command": "on_channel_status",
  "channel": "test",
  "status": "online",
  "users_online": 2,
  "images_supported": true,
  "texting_supported": true,
  "locations_supported": true
}
```


### `on_stream_start`

Indicates the start of the new incoming stream. This event corresponds to `start_stream` command sent by another channel user.

#### Attributes

| Name                    | Type    | Value / Description
|-------------------------|---------|---
| `command`               | string  | `on_stream_start`
| `type`                  | string  | Stream type. Only `audio` is currently supported
| `codec`                 | string  | The name of audio codec used. Required for `audio` streams. Must be `opus`
| `codec_header`          | string  | base64-encoded codec header buffer. Required for `opus` streams
| `packet_duration`       | integer | Audio packet duration in milliseconds. Values between 2.5 ms and 60 ms are supported
| `stream_id `            | integer | The id of the stream that started
| `channel `              | string  | The name of the channel
| `username `             | string  | Instead of `channel` on a [1:1 message](#11-messages): the other party. Requires the `direct_messages` feature
| `from `                 | string  | The username of the sender of the message
| `for `                  | string  | The username of the recipient of the message if it was sent with `for` parameter 
| `translations_enabled ` | boolean | (optional) Whether translations are enabled for this channel
| `language `             | string  | (optional) The ISO 639-1 language code of the sender
| `call_id `              | integer | (optional) Present when the stream is a `play_dispatch_message` playback: the dispatch call the message belongs to
| `message_id `           | integer | (optional) Present when the stream is a `play_dispatch_message` or `play_history_message` playback: the played message's id. The replay runs on its own `stream_id`

#### Example:

```json
{
  "command": "on_stream_start",
  "type": "audio",
  "codec": "opus",
  "codec_header": "gD4BPA==",
  "packet_duration": 20,
  "stream_id": 22695,
  "channel": "test",
  "from": "alex",
  "for": "jim"
}
```

### `on_stream_stop` 
Indicates the stop of the incoming stream. This event corresponds to `stop_stream` command sent by another channel user.

#### Attributes

| Name | Type | Value / Description
|---|---|---
| `command` | string | `on_stream_stop `
| `stream_id ` | integer | The id of the stream that stopped

#### Example:

```json
{
  "command": "on_stream_stop",
  "stream_id": 22695
}
```

### `on_dispatch_call_status`

Reports a dispatch call changing state on a dispatch channel: a new call entering the queue, a dispatcher taking it, or the call ending. See [Dispatch calls](#dispatch-calls).

#### Attributes

| Name | Type | Value / Description
|---|---|---
| `command` | string | `on_dispatch_call_status `
| `channel` | string | The dispatch channel name
| `status` | string | `received` (a new pending call), `taken`, or `ended`
| `call_id` | integer | The call id
| `dispatcher` | string | (only with `taken`) The username of the dispatcher who took the call
| `dispatcher_display_name` | string | (only with `taken`) The dispatcher's display name
| `dispatcher_profile_picture` | string | (only with `taken`) URL of the dispatcher's profile picture, when one is set

#### Example:

```json
{
  "command": "on_dispatch_call_status",
  "channel": "Dispatch",
  "status": "taken",
  "call_id": 1758300000123,
  "dispatcher": "dispatcher1",
  "dispatcher_display_name": "Mary Chan"
}
```

### `on_transcription`
Request transcriptions by including `features` on `logon` with `transcriptions` set to `true`. When transcriptions are enabled and supported by the network, the server delivers this event for voice messages (incoming and outgoing on Zello Work). Each event includes a `stream_id` that matches the `stream_id` of the voice stream. Transcriptions are sent for completed messages, or when a message reaches the one-minute mark.

#### Attributes

| Name            | Type             | Value / Description
|-----------------|------------------|---
| `command`       | string           | `on_transcription `
| `text`          | string           | The voice message transcription
| `stream_id `    | integer          | The id of the stream this transcription is for
| `confidence`    | number           | Percentage (0-1) confidence in the transcription accuracy
| `sender `       | string           | The username of the sender of the message
| `language `     | string           | The ISO 639-1 language code of the transcription
| `truncated `    | boolean          | Whether the transcription is partial or for the whole message
| `translations ` | array of objects | (optional) Translations of this transcription. Each object contains two strings, `language` and `message`

### `on_user_profiles`
Carries the profiles of one or more users. Sent only when the client requested the `profiles` feature on `logon`. See [User profiles](#user-profiles) for what triggers it. One event holds at most 100 profiles; a larger batch is split across several events.

#### Attributes

| Name       | Type             | Value / Description
|------------|------------------|---
| `command`  | string           | `on_user_profiles`
| `profiles` | array of objects | The profiles, see below

##### `profiles` entries

`display_name` is always present and follows the same rules Zello apps use: the name set in the Zello Work console, then the profile display name, then the username. Picture fields are omitted when the user has no picture. An entry with no picture fields and no `profile_ts` retracts a profile sent earlier: the user no longer has one.

| Name                    | Type    | Value / Description
|-------------------------|---------|---
| `username`              | string  | The username the profile belongs to
| `display_name`          | string  | The name to show for the user
| `profile_picture`       | string  | (optional) URL of the profile picture
| `profile_picture_thumb` | string  | (optional) URL of the profile picture thumbnail
| `profile_ts`            | integer | (optional) Profile timestamp; absent when the user has no profile

#### Example:

```json
{
  "command": "on_user_profiles",
  "profiles": [
    {
      "username": "sherlock",
      "display_name": "Sherlock Holmes",
      "profile_picture": "https://example.com/profiles/sherlock.jpg",
      "profile_picture_thumb": "https://example.com/profiles/sherlock_thumb.jpg",
      "profile_ts": 1758700000
    },
    {
      "username": "watson",
      "display_name": "watson"
    }
  ]
}
```

### `on_error`
Indicates a server error.

#### Attributes

| Name | Type | Value / Description
|---|---|---
| `command` | string | `on_error `
| `error ` | string | One of the [error codes](#error-codes)

#### Example:

```json
{
  "command": "on_error",
  "error": "server closed connection"
}
```

### `on_image`
Indicates incoming image from the channel. This event corresponds to `send_image` command sent by another channel user.

#### Attributes

| Name | Type | Value / Description
|---|---|---
| `command` | string | `on_image`
| `channel` | string | The name of the channel
| `username` | string | Instead of `channel` on a [1:1 message](#11-messages): the other party. Requires the `direct_messages` feature
| `from ` | string | The username of the sender of the image
| `for ` | string | The username of the recipient of the image if it was sent with `for` parameter
| `message_id` | integer | The id of the image message
| `type` | string | image content type (`jpeg`)
| `height` | integer | Image height (some clients don't provide this value)
| `width` | integer | Image width (some clients don't provide this value)
| `source` | string | Image source (`camera` or `library`)

#### Example:

```json
{
  "command": "on_image",
  "channel": "test",
  "from":"alex",
  "for": false,
  "message_id": 59725,
  "source": "camera",
  "width": 591,
  "height": 1280,
  "ct": "jpeg"
}
```

### Receiving images data
`on_image` event is followed by the sequence of two binary packets with image thumbnail data and full image data.
Fields are stored in network byte order similar to audio stream packets.

#### Image thumbnail packet
`{type(8) = 0x02, message_id(32), image_type(32) = 0x02, data[]}`

#### Full image packet
`{type(8) = 0x02, message_id(32), image_type(32) = 0x01, data[]}`

### `on_text_message`
Indicates incoming text message from the channel.

#### Attributes
| Name | Type | Value / Description
|---|---|---
| `command` | string | `on_text_message`
| `channel` | string | The name of the channel
| `username` | string | Instead of `channel` on a [1:1 message](#11-messages): the other party. Requires the `direct_messages` feature
| `from ` | string | The username of the sender of the text message
| `for ` | string\|boolean | The username of the recipient of the text message if it was sent with `for` parameter, `false` otherwise
| `message_id` | integer | The id of the text message
| `text` | string | Message text

#### Example:

```json
{
  "command": "on_text_message",
  "channel": "test",
  "from": "alex",
  "for": false,
  "message_id": 16777216,
  "text": "Hello Zello!"
}
```

### `on_location`
Indicates incoming shared location from the channel.

#### Attributes
| Name | Type | Value / Description
|---|---|---
| `command` | string | `on_location`
| `channel` | string | The name of the channel
| `username` | string | Instead of `channel` on a [1:1 message](#11-messages): the other party. Requires the `direct_messages` feature
| `from ` | string | The username of the sender of the shared location
| `for ` | string | The username of the recipient of the location if it was sent with `for` parameter
| `message_id` | integer | The id of the shared location message
| `latitude` | number | Shared location latitude
| `longitude` | number | Shared location longitude
| `formatted_address` | string | Shared location reverse geocoding result (street address) 
| `accuracy` | number | Shared location accuracy in meters 


#### Example:

```json
{
  "command": "on_location",
  "channel": "test",
  "from": "alex",
  "message_id": 16777217,
  "latitude": 30.27386375722625,
  "longitude": -97.76014980128478,
  "rgl": "1317 W 6th St, Austin"
}
```

## Error codes

|Error Code | Description
|---|---
|unknown command | Server didn't recognize the command received from the client.
|internal server error | An internal error occured within the server. If the error persists please contact us at support@zello.com.
|invalid json | The command received included malformed JSON.
|invalid request | The server couldn't recognize command format.
|not authorized | Username, password or token are not valid.
|not logged in | Server received a command before successful `logon`.
|not enough params | The command doesn't include some of the required attributes.
|server closed connection | The connection to Zello network was closed. You can try reconnecting.
|channel is not ready | Channel you are trying to talk to is not yet connected. Wait for channel `online` status before sending a message.
|listen only connection | The client tried to send a message over listen-only connection.
|failed to start stream | Unable to start the stream for unknown reason. You can try again later.
|failed to stop stream | Unable to stop the stream for unknown reason. This error is safe to ignore.
|failed to send data | An error occured while trying to send stream data packet.
|invalid audio packet | Malformed audio packet is received.
|not a dispatch channel | A dispatch command was sent to a channel that is not configured as a dispatch channel.
|user not found | The `username` of a 1:1 message is not in the account's contact list.
|user is not ready | The server does not yet know where to deliver to the `username` of a 1:1 message. Try again shortly.
|user is offline | The `username` of a 1:1 message is offline. Offline delivery is not supported yet.
|not supported | The command needs something the session, network, or channel does not have, for example `get_contacts` on an anonymous or listen-only session, which has no contact list, channel history on a network without offline channel messages, or 1:1 images on a Zello Work network with images turned off.
|channel not found | The command names a channel the session is not connected to.
|busy | Another request of the same kind is still in progress on this connection. Retry once it completes.
|stopped | `play_history_message` was cancelled by `stop_history_message` before the stream started.
|not playing | `stop_history_message` was sent with no playback in flight.
|no message | The server no longer holds the requested history message.
|message not playable | The requested history message is not of a kind the command can deliver.
|download failed | The server could not fetch the stored media for the message.
|decrypt failed | The server could not decrypt the stored media for the message.



## Supported features


|Feature| Zello Friends and Family |Zello Work
|---|------------------------|---
|Access channels using authorized user credentials | Supported              | Supported
|Access channels anonymously in listen only mode | Supported              | Not supported
|Send and receive voice messages | Supported              | Supported
|Interoperability with Zello apps on Android, iOS, and PC | Supported              | Supported
|Create and access ad hoc channels anonymously | Planned                | Planned
|Send and receive images | Supported              | Supported
|Send and receive text messages | Supported              | Supported
|Send and receive locations | Supported              | Supported
|Send and receive 1:1 messages with contacts | Supported              | Supported
|Send and receive emergency alerts | -                      | Planned
|Read channel history (offline channel messages) | Not supported          | Supported
