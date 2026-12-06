// Legacy published posts have published: true but may lack the draft flag.
export function isPublishedPost(post) {
	return post?.published === true && post.draft !== true;
}

export function canViewPost(post, user) {
	return isPublishedPost(post) || Boolean(user?.name && user.name === post?.author);
}
