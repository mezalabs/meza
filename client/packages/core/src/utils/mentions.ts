/** Who a message mentions, in the shape the send and edit requests take. */
export interface MessageMentions {
  mentionedUserIds: string[];
  mentionedRoleIds: string[];
  mentionEveryone: boolean;
}
