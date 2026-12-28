// OpenSSH's ProxyUseFdpass accepts a connected socket on stdout. Set TCP_NODELAY
// before login so small handshake packets need not wait for an earlier ACK.
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#else
#define _POSIX_C_SOURCE 200809L
#endif
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

// Match the master's ConnectTimeout for each address, including when a
// host has an unreachable IPv6 address and a usable IPv4 address.
static int connect_address(int fd, const struct addrinfo *addr) {
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0) return -1;
    if (connect(fd, addr->ai_addr, addr->ai_addrlen) != 0) {
        if (errno != EINPROGRESS) return -1;
        struct pollfd ready = {.fd = fd, .events = POLLOUT};
        int result = poll(&ready, 1, 10000);
        if (result == 0) errno = ETIMEDOUT;
        if (result <= 0) return -1;
        int error;
        socklen_t size = sizeof(error);
        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &size) < 0) return -1;
        if (error != 0) {
            errno = error;
            return -1;
        }
    }
    return fcntl(fd, F_SETFL, flags);
}

static int dial(const char *host, const char *port, int family, int tos) {
    struct addrinfo hints = {.ai_family = family, .ai_socktype = SOCK_STREAM,
                             .ai_flags = AI_NUMERICSERV};
    struct addrinfo *addresses;
    int error = getaddrinfo(host, port, &hints, &addresses);
    if (error != 0) {
        fprintf(stderr, "Could not resolve hostname %s: %s\n", host, gai_strerror(error));
        return -1;
    }
    int fd = -1;
    int failure = EHOSTUNREACH;
    for (struct addrinfo *addr = addresses; addr; addr = addr->ai_next) {
        fd = socket(addr->ai_family, addr->ai_socktype, addr->ai_protocol);
        if (fd >= 0 && tos >= 0) {
            if (addr->ai_family == AF_INET6) {
                setsockopt(fd, IPPROTO_IPV6, IPV6_TCLASS, &tos, sizeof(tos));
            } else {
                setsockopt(fd, IPPROTO_IP, IP_TOS, &tos, sizeof(tos));
            }
        }
        if (fd >= 0 && connect_address(fd, addr) == 0) break;
        failure = errno;
        if (fd >= 0) close(fd);
        fd = -1;
    }
    freeaddrinfo(addresses);
    if (fd < 0) {
        fprintf(stderr, "connect to host %s port %s: %s\n", host, port, strerror(failure));
    }
    return fd;
}

static int hand_over(int fd) {
    char byte = 0;
    struct iovec data = {.iov_base = &byte, .iov_len = 1};
    union {
        struct cmsghdr align;
        char bytes[CMSG_SPACE(sizeof(int))];
    } control = {0};
    struct msghdr msg = {.msg_iov = &data, .msg_iovlen = 1,
                         .msg_control = control.bytes, .msg_controllen = sizeof(control.bytes)};
    struct cmsghdr *header = CMSG_FIRSTHDR(&msg);
    header->cmsg_level = SOL_SOCKET;
    header->cmsg_type = SCM_RIGHTS;
    header->cmsg_len = CMSG_LEN(sizeof(fd));
    memcpy(CMSG_DATA(header), &fd, sizeof(fd));
    if (sendmsg(STDOUT_FILENO, &msg, 0) != 1) {
        perror("Passing the TCP socket to ssh");
        return 1;
    }
#ifdef __APPLE__
    // On macOS closing the last local reference in transit can shut down the
    // connection. ssh closes its end of the socket pair after taking the fd.
    struct pollfd receipt = {.fd = STDOUT_FILENO, .events = POLLIN};
    poll(&receipt, 1, 3000);
#endif
    return 0;
}

int main(int argc, char **argv) {
    if (argc != 5) return 1;
    int family;
    if (strcmp(argv[3], "inet") == 0) family = AF_INET;
    else if (strcmp(argv[3], "inet6") == 0) family = AF_INET6;
    else if (strcmp(argv[3], "any") == 0) family = AF_UNSPEC;
    else return 1;

    // OpenSSH applies its interactive IPQoS setting before connecting.
    int tos;
    if (strcmp(argv[4], "none") == 0) tos = -1;
    else if (strcmp(argv[4], "cs0") == 0) tos = 0;
    else if (strcmp(argv[4], "af21") == 0) tos = 0x48;
    else if (strcmp(argv[4], "ef") == 0) tos = 0xb8;
    else return 1;

    int fd = dial(argv[1], argv[2], family, tos);
    if (fd < 0) return 1;
    int on = 1;
    if (setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &on, sizeof(on)) < 0) {
        perror("TCP_NODELAY");
    }
    setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &on, sizeof(on));
    int result = hand_over(fd);
    close(fd);
    return result;
}
