import { getAllRooms, getRoomByUserId, toRoomInfo } from '../store/rooms.js';
import { LobbyEvents, RoomEvents } from '../contracts.js';

/**
 * @param {import("socket.io").Server} io
 * @param {import("socket.io").Socket} socket
 */
export function handleLobbyRooms(io, socket) {
  socket.join("lobby");
  const roomList = getAllRooms().map(toRoomInfo);
  socket.emit(LobbyEvents.ROOMS, roomList);
  const room = getRoomByUserId(socket.data.userId);
  socket.emit(RoomEvents.MEMBERSHIP, room ? toRoomInfo(room) : null);
}
